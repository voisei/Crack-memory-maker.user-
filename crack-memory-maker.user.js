// ==UserScript==
// @name         크랙 요약 메모리 자동 생성 (Gemini)
// @namespace    https://crack.wrtn.ai
// @version      1.0.0
// @author       me
// @description  유저가 턴수를 입력하면 최근 대화를 읽어 장기 기억용 요약 카드(제목 20자 미만 / 날짜·시간·장소 포함 내용 400자 미만)를 만들어주고, 직접 수정 후 크랙 추가창에 자동으로 채워준다.
// @match        https://crack.wrtn.ai/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_xmlhttpRequest
// @connect      generativelanguage.googleapis.com
// @license      MIT
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    // ── 저장 키 (문장 부풀리기 스크립트와 겹치지 않게 cm_ 접두사 사용) ──
    const CM_KEY       = 'cm_gemini_key';
    const CM_MODEL     = 'cm_gemini_model';
    const CM_MODELLIST = 'cm_model_list';
    const CM_TURNS     = 'cm_turns';
    const CM_POS       = 'cm_panel_pos';
    const CM_FABPOS    = 'cm_fab_pos';
    const CM_OPEN      = 'cm_panel_open';

    const DEFAULT_MODELS = [
        { id: 'gemini-3.5-flash',       label: 'Gemini 3.5 Flash' },
        { id: 'gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro Preview' },
        { id: 'gemini-3.1-flash-lite',  label: 'Gemini 3.1 Flash-Lite' },
        { id: 'gemini-3-flash-preview', label: 'Gemini 3 Flash Preview' },
        { id: 'gemini-2.5-flash',       label: 'Gemini 2.5 Flash' },
        { id: 'gemini-2.5-pro',         label: 'Gemini 2.5 Pro' },
    ];

    const TITLE_MAX = 20;   // 제목: 20자 "미만" → 19자까지
    const BODY_MAX  = 400;  // 내용: 400자 "미만" → 399자까지

    // ── 글자 수 (이모지 안전) ──
    function clen(s) { return [...(s || '')].length; }

    function cleanLine(t) {
        return (t || '').replace(/\s+/g, ' ').trim();
    }

    function isVisible(el) {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        if (r.width < 20 || r.height < 8) return false;
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
        return true;
    }

    function inPanel(el) {
        return el.closest && el.closest('#cm-panel');
    }

    // ── UI 텍스트로 오인될 수 있는 줄 거르기 ──
    function isJunkLine(line) {
        if (!line) return true;
        const banned = new Set([
            '요약 메모리', '장기 기억', '단기 기억', '관계도', '목표',
            '추가', '편집', '최신순', '오래된순', '복사', '삭제', '수정',
            '닫기', '확인', '취소', '뒤로', '···', '...'
        ]);
        if (banned.has(line)) return true;
        if (/^총\s*\d+\s*개$/.test(line)) return true;
        if (/^[\s\W_]+$/.test(line)) return true;
        return false;
    }

    // ── 최근 N턴(메시지 묶음) 읽기 ──
    function collectRecentTurns(n) {
        const want = Math.max(1, n || 20);
        let groups = Array.from(document.querySelectorAll('div[data-message-group-id]'))
            .filter(el => !inPanel(el) && isVisible(el));

        // 메시지 묶음을 못 잡으면 큰 텍스트 블록으로 대체 탐색
        if (!groups.length) {
            const cands = Array.from(document.body.querySelectorAll('p, div, article, li'))
                .filter(el => {
                    if (inPanel(el)) return false;
                    if (el.querySelector('textarea, input, button, select')) return false;
                    if (!isVisible(el)) return false;
                    const t = cleanLine(el.innerText || '');
                    return t.length >= 4 && t.length <= 2000 && !isJunkLine(t);
                });
            groups = cands.filter(el => !cands.some(o => o !== el && el.contains(o)));
        }

        groups.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
        const picked = groups.slice(-want);

        const lines = [];
        const seen = new Set();

        for (const el of picked) {
            let t = cleanLine(el.innerText || '');
            // 말풍선에 붙는 UI 버튼 글자 제거
            t = t.replace(/\b복사\b/g, '')
                 .replace(/\b다시 생성\b/g, '')
                 .replace(/\b삭제\b/g, '')
                 .replace(/\b수정\b/g, '')
                 .replace(/\b공유\b/g, '')
                 .replace(/\s+/g, ' ')
                 .trim();
            if (!t || isJunkLine(t)) continue;
            if (seen.has(t)) continue;
            seen.add(t);
            lines.push(t);
        }

        // 프롬프트가 너무 길어지지 않게 뒤(최신)에서 약 9000자까지만
        let joined = lines.join('\n');
        if (joined.length > 9000) joined = joined.slice(-9000);
        return { text: joined, count: picked.length };
    }

    // ── Gemini 모델 목록 ──
    function fetchModels(onDone, onErr) {
        const apiKey = GM_getValue(CM_KEY, '');
        if (!apiKey) { onErr('API 키를 먼저 넣고 저장해 주세요.'); return; }

        GM_xmlhttpRequest({
            method: 'GET',
            url: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=200&key=' + encodeURIComponent(apiKey),
            onload: function (res) {
                if (res.status < 200 || res.status >= 300) { onErr('목록 조회 실패 (' + res.status + ')'); return; }
                try {
                    const data = JSON.parse(res.responseText);
                    const models = (data.models || [])
                        .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
                        .filter(m => /gemini/i.test(m.name || ''))
                        .map(m => ({
                            id: (m.name || '').replace(/^models\//, ''),
                            label: m.displayName || (m.name || '').replace(/^models\//, '')
                        }));
                    if (!models.length) { onErr('쓸 수 있는 모델이 없어요.'); return; }
                    onDone(models);
                } catch (e) { onErr('목록을 읽지 못했어요.'); }
            },
            onerror: function () { onErr('네트워크 오류예요.'); },
            timeout: 30000,
            ontimeout: function () { onErr('시간 초과예요.'); },
        });
    }

    // ── 요약 프롬프트 ──
    function buildSummaryPrompt(turnsText) {
        const system = [
            '너는 롤플레이(캐릭터 채팅) 대화를 읽고, 크랙의 "장기 기억" 요약 메모리 카드 하나로 정리하는 보조다.',
            '아래 대화(위가 과거, 아래가 최신)를 읽고 핵심 사건·감정·관계 변화를 요약한다.',
            '',
            '[반드시 지킬 규칙]',
            '- 결과는 오직 JSON 하나만 출력한다. 설명, 머리말, 코드블록 표시(```)는 절대 붙이지 마라.',
            '- JSON 키는 정확히 이렇게: title, date, time, place, body',
            '- title(제목): 한국어, 공백 포함 ' + (TITLE_MAX - 1) + '자 이하. 짧고 핵심적인 명사구. 따옴표로 감싸지 마라.',
            '- date(날짜): 대화에서 드러난 날짜. 명확하면 그대로, 없으면 "오전/오후" 같은 상대 표현이나 이야기 속 시점으로 추정. 정말 모르면 "불명".',
            '- time(시간): 장면의 시간대(예: 오전 8시경, 저녁 무렵). 모르면 "불명".',
            '- place(장소): 장면의 장소(예: 학교 정문, 집 거실). 모르면 "불명".',
            '- body(내용): 한국어 요약 본문. 무슨 일이 있었는지, 감정선, 관계 변화 위주로.',
            '- 매우 중요: date + time + place + body 를 합쳐 카드로 만들면 전체가 ' + (BODY_MAX - 1) + '자 미만이어야 한다. 그래서 body는 대략 320자 이내로 압축해라.',
            '- 없는 사실을 지어내지 마라. 대화에 근거한 내용만 요약한다.',
            '- 상대 캐릭터의 다음 대사/행동을 새로 만들지 마라. 이미 일어난 일만 정리한다.',
            '',
            '[출력 예시 형식]',
            '{"title":"등굣길 어색한 재회","date":"불명","time":"오전 8시경","place":"학교 정문","body":"..."}'
        ].join('\n');

        const user = [
            '[요약할 대화]',
            turnsText || '(내용 없음)',
            '',
            '위 대화를 장기 기억 카드용 JSON 하나로만 정리해줘.'
        ].join('\n');

        return { system, user };
    }

    function parseSummaryJson(raw) {
        let s = (raw || '').trim();
        s = s.replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
        const a = s.indexOf('{');
        const b = s.lastIndexOf('}');
        if (a >= 0 && b > a) s = s.slice(a, b + 1);
        try {
            const o = JSON.parse(s);
            return {
                title: String(o.title || '').trim(),
                date:  String(o.date  || '').trim(),
                time:  String(o.time  || '').trim(),
                place: String(o.place || '').trim(),
                body:  String(o.body  || '').trim()
            };
        } catch (_) {
            return null;
        }
    }

    function callGeminiSummary(turnsText, onDone, onErr) {
        const apiKey = GM_getValue(CM_KEY, '');
        const model = GM_getValue(CM_MODEL, DEFAULT_MODELS[0].id);
        if (!apiKey) { onErr('API 키가 없어요. ⚙️ 설정에서 먼저 넣어주세요.'); return; }
        if (!turnsText || !turnsText.trim()) { onErr('읽어온 대화가 없어요. 채팅이 화면에 보이는지 확인해 주세요.'); return; }

        const { system, user } = buildSummaryPrompt(turnsText);
        const endpoint = 'https://generativelanguage.googleapis.com/v1beta/models/'
            + encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(apiKey);

        const body = {
            system_instruction: { parts: [{ text: system }] },
            contents: [{ role: 'user', parts: [{ text: user }] }],
            generationConfig: { maxOutputTokens: 4096, temperature: 0.6 }
        };

        GM_xmlhttpRequest({
            method: 'POST',
            url: endpoint,
            headers: { 'Content-Type': 'application/json' },
            data: JSON.stringify(body),
            onload: function (res) {
                if (res.status < 200 || res.status >= 300) {
                    let msg = 'API 에러 (' + res.status + ')';
                    try { const e = JSON.parse(res.responseText); if (e.error && e.error.message) msg += ': ' + e.error.message; } catch (_) {}
                    onErr(msg); return;
                }
                try {
                    const data = JSON.parse(res.responseText);
                    const cand = data.candidates && data.candidates[0];
                    if (!cand || !cand.content) {
                        const reason = (cand && cand.finishReason) || (data.promptFeedback && data.promptFeedback.blockReason) || '알 수 없음';
                        onErr('응답이 비어 있어요 (사유: ' + reason + '). 다시 시도해 주세요.'); return;
                    }
                    const out = (cand.content.parts || []).map(p => p.text || '').join('').trim();
                    const parsed = parseSummaryJson(out);
                    if (!parsed) { onErr('요약 형식을 읽지 못했어요. 다시 시도해 주세요.'); return; }
                    onDone(parsed);
                } catch (err) {
                    onErr('응답을 읽지 못했어요. 콘솔을 확인해 주세요.');
                }
            },
            onerror: function () { onErr('네트워크 오류예요. 연결을 확인해 주세요.'); },
            ontimeout: function () { onErr('시간 초과예요. 다시 시도해 주세요.'); },
            timeout: 60000
        });
    }

    // ── React 입력칸에 값 넣기 ──
    function setNativeValue(el, value) {
        const proto = el.tagName === 'TEXTAREA'
            ? window.HTMLTextAreaElement.prototype
            : window.HTMLInputElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
        if (desc && desc.set) desc.set.call(el, value);
        else el.value = value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
    }

    // ── 크랙 "추가" 버튼 / 추가 입력창 찾기 ──
    function findAddButton() {
        const btns = Array.from(document.querySelectorAll('button, [role="button"], a'));
        return btns.find(b => !inPanel(b) && isVisible(b)
            && cleanLine(b.innerText || b.textContent || '').replace(/\s+/g, '') === '추가') || null;
    }

    function findOpenMemoryForm() {
        const containers = Array.from(document.querySelectorAll(
            '[role="dialog"], [class*="modal" i], [class*="sheet" i], [class*="drawer" i], [class*="dialog" i], form'
        )).filter(el => !inPanel(el) && isVisible(el));

        for (const c of containers) {
            const tas = Array.from(c.querySelectorAll('textarea')).filter(isVisible);
            const inputs = Array.from(c.querySelectorAll('input[type="text"], input:not([type])')).filter(isVisible);
            if (tas.length || inputs.length >= 1) return c;
        }
        return null;
    }

    // 추가창을 열고(가능하면), 제목/내용 칸을 대신 채운다. 저장은 하지 않는다.
    function fillMemoryForm(title, content, done) {
        const tryFill = () => {
            let tries = 0;
            const timer = setInterval(() => {
                tries++;
                const form = findOpenMemoryForm();
                if (form) {
                    clearInterval(timer);
                    const inputs = Array.from(form.querySelectorAll('input[type="text"], input:not([type])')).filter(isVisible);
                    const tas = Array.from(form.querySelectorAll('textarea')).filter(isVisible);

                    let titleEl = inputs[0] || null;
                    let bodyEl = tas[0] || inputs[1] || null;

                    let okTitle = false, okBody = false;
                    if (titleEl) { setNativeValue(titleEl, title); okTitle = true; }
                    if (bodyEl && bodyEl !== titleEl) { setNativeValue(bodyEl, content); okBody = true; }

                    done({ ok: okTitle || okBody, okTitle, okBody });
                } else if (tries > 15) {
                    clearInterval(timer);
                    done({ ok: false, noForm: true });
                }
            }, 180);
        };

        // 이미 추가창이 열려 있으면 바로 채우고, 아니면 추가 버튼을 눌러본다.
        if (findOpenMemoryForm()) { tryFill(); return; }
        const addBtn = findAddButton();
        if (addBtn) { addBtn.click(); setTimeout(tryFill, 250); }
        else { done({ ok: false, noButton: true }); }
    }

    function copyToClipboard(txt, ok, fail) {
        (navigator.clipboard ? navigator.clipboard.writeText(txt) : Promise.reject())
            .then(ok)
            .catch(() => {
                const ta = document.createElement('textarea');
                ta.value = txt;
                document.body.appendChild(ta);
                ta.select();
                try { document.execCommand('copy'); ok(); } catch (_) { fail(); }
                document.body.removeChild(ta);
            });
    }

    // ── 스타일 ──
    const CSS = `
    #cm-panel, #cm-fab {
        position: fixed; z-index: 2147483600;
        font-family: 'Pretendard','Noto Sans KR',system-ui,sans-serif;
        box-sizing: border-box;
    }
    #cm-panel *, #cm-fab * { box-sizing: border-box; }
    #cm-panel {
        width: 340px; max-width: calc(100vw - 24px);
        background: #1d1f27; color: #e9eaf0;
        border: 1px solid #33384a; border-radius: 16px;
        box-shadow: 0 12px 40px rgba(0,0,0,.45);
        display: flex; flex-direction: column; overflow: hidden;
        font-size: 13px; max-height: calc(100dvh - 24px);
    }
    #cm-head {
        display: flex; align-items: center; gap: 8px; padding: 10px 12px;
        cursor: grab; user-select: none; touch-action: none;
        background: linear-gradient(135deg,#3a2d5a,#23262f);
        border-bottom: 1px solid #33384a;
    }
    #cm-head.dragging { cursor: grabbing; }
    #cm-title { font-weight: 700; font-size: 13px; flex: 1; letter-spacing: -.2px; }
    #cm-head button {
        background: transparent; border: none; color: #b9bcca; cursor: pointer;
        font-size: 15px; padding: 2px 5px; border-radius: 6px; line-height: 1;
    }
    #cm-head button:hover { background: #3a3f52; color: #fff; }
    #cm-body {
        padding: 12px; display: flex; flex-direction: column; gap: 10px;
        overflow-y: auto; -webkit-overflow-scrolling: touch; flex: 1 1 auto; min-height: 0;
    }
    .cm-label { font-size: 11px; font-weight: 700; color: #9aa0b4; margin: 0 0 -4px 2px; }
    .cm-turnrow { display: flex; align-items: center; gap: 8px; }
    .cm-turnrow input {
        width: 74px; text-align: center; background: #14161c; color: #e9eaf0;
        border: 1px solid #33384a; border-radius: 9px; padding: 9px; font-size: 14px; font-family: inherit;
    }
    .cm-turnrow span { font-size: 12px; color: #b9bcca; }
    #cm-go {
        width: 100%; padding: 11px; border: none; border-radius: 10px; cursor: pointer;
        background: linear-gradient(135deg,#8a5cff,#6c7bff); color: #fff;
        font-size: 13px; font-weight: 700;
    }
    #cm-go:hover { filter: brightness(1.08); }
    #cm-go:disabled { opacity: .6; cursor: default; }
    #cm-status { font-size: 12px; color: #9aa0b4; min-height: 16px; }
    #cm-status.err { color: #ff8a8a; }

    #cm-result { display: none; flex-direction: column; gap: 8px;
        border-top: 1px dashed #33384a; padding-top: 10px; }
    #cm-result.show { display: flex; }
    .cm-field { display: flex; flex-direction: column; gap: 4px; }
    .cm-field .cm-fhead { display: flex; justify-content: space-between; align-items: baseline; }
    .cm-count { font-size: 10.5px; color: #7a809a; }
    .cm-count.warn { color: #ff8a8a; font-weight: 700; }
    #cm-result input, #cm-result textarea {
        width: 100%; background: #14161c; color: #e9eaf0;
        border: 1px solid #33384a; border-radius: 9px; padding: 9px;
        font-size: 13px; font-family: inherit; line-height: 1.5;
    }
    #cm-result input:focus, #cm-result textarea:focus { outline: none; border-color: #8a5cff; }
    #cm-title-in { border-left: 3px solid #ffcf5f; }
    #cm-body-in { min-height: 120px; max-height: 260px; resize: vertical; border-left: 3px solid #8a5cff; }
    .cm-dt-row { display: flex; gap: 6px; }
    .cm-dt-row .cm-field { flex: 1; }
    #cm-preview {
        white-space: pre-wrap; word-break: break-word; background: #101218;
        border: 1px solid #2a2e3c; border-radius: 9px; padding: 9px; font-size: 12px;
        line-height: 1.55; color: #cdd1e0; max-height: 150px; overflow-y: auto;
    }
    .cm-btns { display: flex; gap: 6px; flex-wrap: wrap; }
    .cm-btns button { flex: 1; padding: 9px; border-radius: 9px; cursor: pointer;
        font-size: 12px; font-weight: 700; border: 1px solid #4a4f63; background: #23262f; color: #e9eaf0; min-width: 90px; }
    .cm-btns button:hover { background: #2d3140; }
    #cm-fill { background: linear-gradient(135deg,#3ecf8e,#2fb3c0); color: #07241c; border: none; }
    #cm-fill:hover { filter: brightness(1.06); }

    #cm-settings { display: none; flex-direction: column; gap: 9px; padding: 12px;
        border-top: 1px solid #33384a; background: #191b22; overflow-y: auto; min-height: 0; }
    #cm-settings.show { display: flex; }
    #cm-settings label { font-size: 12px; color: #b9bcca; font-weight: 600; }
    #cm-settings input, #cm-settings select {
        width: 100%; background: #14161c; color: #e9eaf0; border: 1px solid #33384a;
        border-radius: 9px; padding: 9px; font-size: 13px; font-family: inherit; }
    #cm-settings input:focus, #cm-settings select:focus { outline: none; border-color: #8a5cff; }
    #cm-fetch { padding: 8px; border: 1px solid #4a4f63; border-radius: 9px; cursor: pointer;
        background: #23262f; color: #cdd1e0; font-size: 12px; font-weight: 600; }
    #cm-fetch:hover { background: #2d3140; }
    #cm-fetch:disabled { opacity: .6; cursor: default; }
    #cm-fetch-status { font-size: 11px; color: #9aa0b4; min-height: 14px; }
    #cm-fetch-status.err { color: #ff8a8a; }
    #cm-save { padding: 9px; border: none; border-radius: 9px; cursor: pointer;
        background: #8a5cff; color: #fff; font-weight: 700; font-size: 13px; }
    .cm-note { font-size: 11px; color: #777c8e; line-height: 1.5; }

    #cm-fab {
        right: 18px; bottom: calc(80px + env(safe-area-inset-bottom, 0px));
        width: 52px; height: 52px; border-radius: 50%; touch-action: none;
        background: linear-gradient(135deg,#8a5cff,#6c7bff); color: #fff; border: none;
        cursor: pointer; font-size: 22px; display: none; align-items: center; justify-content: center;
        box-shadow: 0 8px 24px rgba(138,92,255,.5);
    }
    #cm-fab.show { display: flex; }
    @media (max-width: 640px) {
        #cm-panel { width: min(340px, calc(100vw - 20px)); max-height: calc(100dvh - 12px); }
    }
    `;

    function injectStyle() {
        const s = document.createElement('style');
        s.textContent = CSS;
        document.head.appendChild(s);
    }

    function buildUI() {
        const panel = document.createElement('div');
        panel.id = 'cm-panel';
        panel.innerHTML = `
            <div id="cm-head">
                <span id="cm-title">🧠 요약 메모리 생성기</span>
                <button id="cm-gear" title="설정">⚙️</button>
                <button id="cm-min" title="닫기">✕</button>
            </div>

            <div id="cm-body">
                <div class="cm-label">🔢 최근 몇 턴을 요약할까요?</div>
                <div class="cm-turnrow">
                    <input id="cm-turns" type="number" min="1" max="200" value="20">
                    <span>턴 (화면에 보이는 대화 기준)</span>
                </div>

                <button id="cm-go">✨ 요약 카드 만들기</button>
                <div id="cm-status"></div>

                <div id="cm-result">
                    <div class="cm-field">
                        <div class="cm-fhead">
                            <span class="cm-label" style="margin:0">📌 제목</span>
                            <span class="cm-count" id="cm-title-count">0/${TITLE_MAX - 1}</span>
                        </div>
                        <input id="cm-title-in" type="text" maxlength="40" placeholder="예: 등굣길 어색한 재회">
                    </div>

                    <div class="cm-dt-row">
                        <div class="cm-field">
                            <span class="cm-label" style="margin:0">📅 날짜</span>
                            <input id="cm-date-in" type="text" placeholder="예: 불명 / 3월 15일">
                        </div>
                        <div class="cm-field">
                            <span class="cm-label" style="margin:0">⏰ 시간</span>
                            <input id="cm-time-in" type="text" placeholder="예: 오전 8시경">
                        </div>
                    </div>

                    <div class="cm-field">
                        <span class="cm-label" style="margin:0">📍 장소</span>
                        <input id="cm-place-in" type="text" placeholder="예: 학교 정문">
                    </div>

                    <div class="cm-field">
                        <div class="cm-fhead">
                            <span class="cm-label" style="margin:0">📝 본문</span>
                        </div>
                        <textarea id="cm-body-in" placeholder="요약 본문..."></textarea>
                    </div>

                    <div class="cm-field">
                        <div class="cm-fhead">
                            <span class="cm-label" style="margin:0">👀 최종 내용 (이대로 저장돼요)</span>
                            <span class="cm-count" id="cm-body-count">0/${BODY_MAX - 1}</span>
                        </div>
                        <div id="cm-preview"></div>
                    </div>

                    <div class="cm-btns">
                        <button id="cm-fill">➕ 크랙에 채우기</button>
                        <button id="cm-copy">📋 복사</button>
                        <button id="cm-redo">🔄 다시 만들기</button>
                    </div>
                    <div class="cm-note">💡 채우기 전에 크랙의 <b>요약 메모리 › 장기 기억</b> 화면을 열어두세요. 채운 뒤 <b>크랙의 저장(추가) 버튼</b>은 직접 눌러 확인해 주세요. (자동 저장은 안 해요)</div>
                </div>
            </div>

            <div id="cm-settings">
                <label>🔑 Gemini API 키</label>
                <input id="cm-key" type="password" placeholder="AIza...">

                <label>🤖 모델</label>
                <select id="cm-model"></select>
                <button id="cm-fetch">🔄 사용 가능한 모델 불러오기</button>
                <div id="cm-fetch-status"></div>

                <button id="cm-save">저장</button>
                <div class="cm-note">API 키는 이 브라우저에만 저장돼요. 요약할 때 최근 대화가 Gemini로 전송돼요. 개인정보/비밀번호는 넣지 마세요.</div>
            </div>
        `;
        document.body.appendChild(panel);

        const fab = document.createElement('button');
        fab.id = 'cm-fab';
        fab.title = '요약 메모리 생성기 열기/닫기';
        fab.textContent = '🧠';
        document.body.appendChild(fab);

        wireUp(panel, fab);
    }

    function wireUp(panel, fab) {
        const $ = s => panel.querySelector(s);

        const turnsIn = $('#cm-turns');
        const goBtn = $('#cm-go');
        const statusEl = $('#cm-status');
        const resultBox = $('#cm-result');
        const settings = $('#cm-settings');
        const modelSel = $('#cm-model');
        const fetchBtn = $('#cm-fetch');
        const fetchStat = $('#cm-fetch-status');

        const titleIn = $('#cm-title-in');
        const dateIn = $('#cm-date-in');
        const timeIn = $('#cm-time-in');
        const placeIn = $('#cm-place-in');
        const bodyIn = $('#cm-body-in');
        const preview = $('#cm-preview');
        const titleCount = $('#cm-title-count');
        const bodyCount = $('#cm-body-count');

        // 위치 복원
        const pos = GM_getValue(CM_POS, null);
        if (pos && typeof pos.left === 'number') {
            panel.style.left = pos.left + 'px'; panel.style.top = pos.top + 'px'; panel.style.right = 'auto';
        } else {
            panel.style.right = '18px'; panel.style.top = '90px';
        }
        if (GM_getValue(CM_OPEN, true) === false) panel.style.display = 'none';

        fab.classList.add('show');
        const fpos = GM_getValue(CM_FABPOS, null);
        if (fpos && typeof fpos.left === 'number') {
            fab.style.left = fpos.left + 'px'; fab.style.top = fpos.top + 'px';
            fab.style.right = 'auto'; fab.style.bottom = 'auto';
        }

        turnsIn.value = GM_getValue(CM_TURNS, 20);
        turnsIn.addEventListener('change', () => {
            let v = parseInt(turnsIn.value, 10) || 20;
            v = Math.max(1, Math.min(200, v));
            turnsIn.value = v;
            GM_setValue(CM_TURNS, v);
        });

        $('#cm-key').value = GM_getValue(CM_KEY, '');

        function populateModels(list, selected) {
            modelSel.innerHTML = '';
            list.forEach(m => {
                const o = document.createElement('option');
                o.value = m.id; o.textContent = m.label;
                modelSel.appendChild(o);
            });
            const want = selected || GM_getValue(CM_MODEL, list[0] && list[0].id);
            if (want && list.some(m => m.id === want)) modelSel.value = want;
            else if (list[0]) modelSel.value = list[0].id;
        }
        let storedList = GM_getValue(CM_MODELLIST, null);
        if (!Array.isArray(storedList) || !storedList.length) storedList = DEFAULT_MODELS;
        populateModels(storedList);

        let statusTimer = null;
        function flash(msg, isErr) {
            statusEl.textContent = msg;
            statusEl.classList.toggle('err', !!isErr);
            if (statusTimer) clearTimeout(statusTimer);
            if (!isErr && msg) statusTimer = setTimeout(() => { statusEl.textContent = ''; }, 3000);
        }

        // ── 미리보기(최종 내용) 만들기 ──
        function composeContent() {
            const d = (dateIn.value || '').trim();
            const t = (timeIn.value || '').trim();
            const p = (placeIn.value || '').trim();
            const b = (bodyIn.value || '').trim();

            const headParts = [];
            if (d && d !== '불명') headParts.push(d);
            if (t && t !== '불명') headParts.push(t);
            let head = headParts.join(' ');
            if (p && p !== '불명') head = head ? (head + ' · ' + p) : p;
            if (!head) head = (d || t || p) ? [d, t, p].filter(Boolean).join(' ') : '(시간·장소 불명)';

            return head + '\n\n' + b;
        }

        function refreshPreview() {
            const tl = clen(titleIn.value.trim());
            titleCount.textContent = tl + '/' + (TITLE_MAX - 1);
            titleCount.classList.toggle('warn', tl >= TITLE_MAX);

            const content = composeContent();
            preview.textContent = content;
            const bl = clen(content);
            bodyCount.textContent = bl + '/' + (BODY_MAX - 1);
            bodyCount.classList.toggle('warn', bl >= BODY_MAX);
        }

        [titleIn, dateIn, timeIn, placeIn, bodyIn].forEach(el => {
            el.addEventListener('input', refreshPreview);
        });

        function showResult(data) {
            titleIn.value = data.title || '';
            dateIn.value = data.date || '';
            timeIn.value = data.time || '';
            placeIn.value = data.place || '';
            bodyIn.value = data.body || '';
            resultBox.classList.add('show');
            refreshPreview();

            const warns = [];
            if (clen(titleIn.value.trim()) >= TITLE_MAX) warns.push('제목이 20자를 넘었어요');
            if (clen(composeContent()) >= BODY_MAX) warns.push('내용이 400자를 넘었어요');
            if (warns.length) flash('⚠️ ' + warns.join(' / ') + ' — 살짝 줄여주세요.', true);
            else flash('요약 완성! 필요하면 수정하고 채우기 눌러주세요 ✅');
        }

        function run() {
            const n = Math.max(1, Math.min(200, parseInt(turnsIn.value, 10) || 20));
            turnsIn.value = n; GM_setValue(CM_TURNS, n);

            if (!GM_getValue(CM_KEY, '')) { flash('먼저 ⚙️ 설정에서 API 키를 넣어주세요.', true); return; }

            const { text, count } = collectRecentTurns(n);
            if (!text) { flash('대화를 못 읽었어요 😅 채팅 화면이 보이는 상태에서 눌러주세요.', true); return; }

            goBtn.disabled = true;
            flash('최근 ' + count + '턴 읽고 요약 중… ✍️');

            callGeminiSummary(
                text,
                data => { showResult(data); goBtn.disabled = false; },
                err => { flash(err, true); goBtn.disabled = false; }
            );
        }

        goBtn.addEventListener('click', run);
        $('#cm-redo').addEventListener('click', run);

        $('#cm-copy').addEventListener('click', () => {
            const text = titleIn.value.trim() + '\n\n' + composeContent();
            copyToClipboard(text,
                () => flash('복사했어요 📋 크랙 추가창에 붙여넣으세요.'),
                () => flash('복사 실패 😢', true));
        });

        $('#cm-fill').addEventListener('click', () => {
            const title = titleIn.value.trim();
            const content = composeContent();
            if (!title && !content.trim()) { flash('먼저 요약을 만들어 주세요.', true); return; }

            if (clen(title) >= TITLE_MAX) { flash('제목을 20자 미만으로 줄여주세요 🙏', true); return; }
            if (clen(content) >= BODY_MAX) { flash('내용을 400자 미만으로 줄여주세요 🙏', true); return; }

            flash('크랙 추가창을 열고 채우는 중… 📝');
            fillMemoryForm(title, content, r => {
                if (r.ok) {
                    let m = '채웠어요! 크랙 화면에서 확인하고 저장(추가)을 직접 눌러주세요 ✅';
                    if (r.okTitle && !r.okBody) m = '제목만 채웠어요. 내용 칸을 못 찾아서요 😅 내용은 복사해서 붙여넣어 주세요.';
                    flash(m);
                } else if (r.noButton) {
                    copyToClipboard(title + '\n\n' + content,
                        () => flash('크랙 "추가" 버튼을 못 찾았어요 😢 대신 복사해뒀어요. 요약 메모리 화면에서 붙여넣어 주세요.', true),
                        () => flash('크랙 "추가" 버튼을 못 찾았어요 😢 요약 메모리 화면을 열고 다시 시도해 주세요.', true));
                } else {
                    copyToClipboard(title + '\n\n' + content,
                        () => flash('추가 입력창을 못 찾아서 대신 복사해뒀어요 📋 붙여넣어 주세요.', true),
                        () => flash('추가 입력창을 못 찾았어요 😢 요약 메모리 › 장기 기억에서 추가를 누르고 다시 시도해 주세요.', true));
                }
            });
        });

        // ── 설정 ──
        $('#cm-gear').addEventListener('click', () => {
            settings.classList.toggle('show');
        });

        fetchBtn.addEventListener('click', () => {
            GM_setValue(CM_KEY, $('#cm-key').value.trim());
            fetchBtn.disabled = true;
            fetchStat.classList.remove('err');
            fetchStat.textContent = '불러오는 중…';
            fetchModels(
                models => {
                    GM_setValue(CM_MODELLIST, models);
                    populateModels(models, modelSel.value);
                    fetchStat.textContent = models.length + '개 불러왔어요 ✅';
                    fetchBtn.disabled = false;
                },
                err => { fetchStat.classList.add('err'); fetchStat.textContent = err; fetchBtn.disabled = false; }
            );
        });

        $('#cm-save').addEventListener('click', () => {
            GM_setValue(CM_KEY, $('#cm-key').value.trim());
            if (modelSel.value) GM_setValue(CM_MODEL, modelSel.value);
            settings.classList.remove('show');
            flash('저장됐어요 ✅');
        });

        $('#cm-min').addEventListener('click', () => {
            panel.style.display = 'none';
            GM_setValue(CM_OPEN, false);
        });

        // ── FAB 드래그 + 토글 ──
        let fabDrag = false, fabMoved = false, fabId = null, fabOffX = 0, fabOffY = 0, fabSX = 0, fabSY = 0;
        fab.addEventListener('pointerdown', e => {
            fabDrag = true; fabMoved = false; fabId = e.pointerId;
            const r = fab.getBoundingClientRect();
            fabOffX = e.clientX - r.left; fabOffY = e.clientY - r.top; fabSX = e.clientX; fabSY = e.clientY;
            try { fab.setPointerCapture(e.pointerId); } catch (_) {}
        });
        fab.addEventListener('pointermove', e => {
            if (!fabDrag || e.pointerId !== fabId) return;
            if (Math.abs(e.clientX - fabSX) + Math.abs(e.clientY - fabSY) > 6) fabMoved = true;
            if (!fabMoved) return;
            let l = e.clientX - fabOffX, t = e.clientY - fabOffY;
            l = Math.max(0, Math.min(l, window.innerWidth - fab.offsetWidth));
            t = Math.max(0, Math.min(t, window.innerHeight - fab.offsetHeight));
            fab.style.left = l + 'px'; fab.style.top = t + 'px'; fab.style.right = 'auto'; fab.style.bottom = 'auto';
            e.preventDefault();
        });
        function fabEnd(e) {
            if (!fabDrag) return;
            if (e && e.pointerId != null && e.pointerId !== fabId) return;
            fabDrag = false; fabId = null;
            if (fabMoved) {
                const r = fab.getBoundingClientRect();
                GM_setValue(CM_FABPOS, { left: r.left, top: r.top });
                return;
            }
            const isOpen = panel.style.display !== 'none';
            if (isOpen) { panel.style.display = 'none'; GM_setValue(CM_OPEN, false); }
            else { panel.style.display = 'flex'; GM_setValue(CM_OPEN, true); setTimeout(() => clampIntoView(false), 0); }
        }
        fab.addEventListener('pointerup', fabEnd);
        fab.addEventListener('pointercancel', fabEnd);

        // ── 패널 드래그 ──
        function clampIntoView(save) {
            const w = panel.offsetWidth, h = panel.offsetHeight;
            let l = parseFloat(panel.style.left), t = parseFloat(panel.style.top);
            const r = panel.getBoundingClientRect();
            if (isNaN(l)) l = r.left;
            if (isNaN(t)) t = r.top;
            l = Math.max(0, Math.min(l, Math.max(0, window.innerWidth - w)));
            t = Math.max(0, Math.min(t, Math.max(0, window.innerHeight - h)));
            panel.style.left = l + 'px'; panel.style.top = t + 'px'; panel.style.right = 'auto';
            if (save) GM_setValue(CM_POS, { left: l, top: t });
        }

        const head = $('#cm-head');
        let dragging = false, offX = 0, offY = 0, activeId = null;
        head.addEventListener('pointerdown', e => {
            if (e.target.tagName === 'BUTTON') return;
            dragging = true; activeId = e.pointerId; head.classList.add('dragging');
            const r = panel.getBoundingClientRect();
            offX = e.clientX - r.left; offY = e.clientY - r.top; panel.style.right = 'auto';
            try { head.setPointerCapture(e.pointerId); } catch (_) {}
            e.preventDefault();
        });
        head.addEventListener('pointermove', e => {
            if (!dragging || e.pointerId !== activeId) return;
            let l = e.clientX - offX, t = e.clientY - offY;
            l = Math.max(0, Math.min(l, window.innerWidth - panel.offsetWidth));
            t = Math.max(0, Math.min(t, window.innerHeight - panel.offsetHeight));
            panel.style.left = l + 'px'; panel.style.top = t + 'px';
            e.preventDefault();
        });
        function endDrag(e) {
            if (!dragging) return;
            if (e && e.pointerId != null && e.pointerId !== activeId) return;
            dragging = false; activeId = null; head.classList.remove('dragging');
            const r = panel.getBoundingClientRect();
            GM_setValue(CM_POS, { left: r.left, top: r.top });
        }
        head.addEventListener('pointerup', endDrag);
        head.addEventListener('pointercancel', endDrag);

        window.addEventListener('resize', () => clampIntoView(true));
        setTimeout(() => clampIntoView(false), 0);
    }

    function init() {
        if (document.getElementById('cm-panel')) return;
        injectStyle();
        buildUI();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
