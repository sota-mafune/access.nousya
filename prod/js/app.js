/*
 * 納車行程管理ウィジェット（Zoho CRM の Web タブに置く外部ホストのウィジェット）
 *
 * ① 未納車一覧: ログインしているアカウントが担当（Owner）で、納車完了でなく、売却区分が「一般」の受注車両。納車予定が近い順。
 *    画面の上の「担当」（受注車両の 担当 field4）で絞る。選んだ担当はこの端末に覚える。管理者は全件・店舗でも絞れる。
 * ② 1台の画面: 本番ビュー「未納車_岩槻店」の列の順（js/config.js）に項目を並べ、その場で入れて保存。変えた項目だけを送る。
 *    送る前に最新を読み直し、開いた後に他で変わっていれば送らない。送った後に読み戻して画面に出す。
 * ③ ページの切り替え（v=20261214a）: 未納車一覧 / 納車済み一覧（納車完了がオンで、納車日がその月の車）/ ダッシュボード（読むだけ）。
 *    納車済み一覧は未納車一覧と同じ表・カード・1台の画面を使う（state.rows を表示中のページの行にする）。
 *    行頭に納車ステージのチップ（色は js/config.js の stageColors）。
 *
 * 項目の対応は js/config.js（NOUSYA_CONFIG）だけに書く。このファイルは会社に依らない。
 * 秘密情報・組織の id はここに書かない（必要なものは実行時に SDK で読む）。
 */
(function () {
    "use strict";

    var CFG = window.NOUSYA_CONFIG;
    var PAGE = 200;            // COQL は1回 200 件まで
    var MAX_ROWS = 4000;       // 一覧に読む上限（これを超えたら知らせる）
    var INIT_TIMEOUT_MS = 15000;

    var state = {
        user: null,
        isAdmin: false,
        fieldSet: null,        // CRM に在る項目の api_name（読めなければ null）
        rows: [],
        truncated: false,
        staff: "",             // "" = すべて
        store: "",
        listStale: false,
        listPos: null,         // 1台の画面を開く前の一覧の位置・選んでいるセル（戻ったときに戻す）
        listSeq: 0,           // 一覧の読み込みの連番（遅れて返った古い結果を捨てる）
        viewSeq: 0,            // 1台の画面の読み込みの連番（同じ）
        listLoading: false,
        saving: false,
        meta: {},              // 表: 行（受注車両の id）ごとの入力・保存の状態
        gridMode: false,       // 広い画面で表を出しているか
        gridView: [], gridCols: [], active: null, editing: null,
        namesInList: true,     // 一覧で参照の名前（商談名）を読めたか
        taskSum: null,         // 受注車両の id → { n: 未完了の件数, due: いちばん近い期限 }。読めなければ null（表は「—」）
        lastRefresh: 0, refreshSkip: "", refreshSeq: 0, refreshing: false, flashChanged: {},
        sort: null,            // 見出しで選んだ並び { key: 列の名前（colKey）, dir: 1 昇順 / -1 降順 }。null は元の並び
        sorts: { open: null, done: null },   // ページごとの並び（state.sort は表示中のページのもの）
        pins: [],              // 見出しの「固定」で固定した列の名前（固定した順。ページで共通）
        page: "open",          // 表示中のページ: open 未納車一覧 / done 納車済み一覧 / dash ダッシュボード
        doneMonth: "",         // 納車済み一覧の月（"YYYY-MM"、"__nodate__" は納車日が空）。"" は今月
        quick: null,           // ダッシュボードのカードから移ったときの未納車一覧の絞り込み { key, label }
        openCache: null,       // 未納車一覧で読んだ行（ダッシュボードで使い回す）{ rows, at, exServer, truncated }
        dash: null,            // ダッシュボードの元の行 { open, openAt, done, doneAt, exServer, truncated }
        cur: null              // 開いている1台: { id, base, values, seq }
    };

    // ---------------------------------------------------------------- 小道具
    function $(id) { return document.getElementById(id); }
    function esc(v) {
        return String(v === null || v === undefined ? "" : v)
            .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
    }
    function pad2(n) { return ("0" + n).slice(-2); }
    // 値をそろえる（空・-None- は ""、真偽はそのまま、日付・日時は文字のまま）
    function norm(v) {
        if (v === null || v === undefined) return "";
        if (typeof v === "boolean") return v;
        if (typeof v === "object") {
            if (v.name !== undefined) return String(v.name);
            if (v.id !== undefined) return String(v.id);
            return JSON.stringify(v);
        }
        var s = String(v);
        if (s === "-None-") return "";
        return s;
    }
    function normBool(v) { return v === true || v === "true"; }
    function dateOnly(v) { var s = norm(v); return typeof s === "string" ? s.slice(0, 10) : ""; }
    function todayStr() { var d = new Date(); return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()); }
    function daysBetween(fromStr, toStr) {
        var a = fromStr.split("-").map(Number), b = toStr.split("-").map(Number);
        return Math.round((Date.UTC(b[0], b[1] - 1, b[2]) - Date.UTC(a[0], a[1] - 1, a[2])) / 86400000);
    }
    function fmtDate(v) {
        var s = dateOnly(v);
        if (!s || s.length < 10) return "";
        var p = s.split("-").map(Number);
        var w = "日月火水木金土".charAt(new Date(p[0], p[1] - 1, p[2]).getDay());
        return p[0] + "/" + p[1] + "/" + p[2] + "（" + w + "）";
    }
    function fmtDateTime(v) {
        var s = norm(v);
        if (!s) return "";
        var d = new Date(s);
        if (isNaN(d.getTime())) return s;
        return d.getFullYear() + "/" + (d.getMonth() + 1) + "/" + d.getDate() + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
    }
    // 今の時刻を CRM の日時の形（2026-11-20T10:15:00+09:00）で
    function nowIso() {
        var d = new Date(), off = -d.getTimezoneOffset(), sign = off >= 0 ? "+" : "-";
        off = Math.abs(off);
        return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + "T" + pad2(d.getHours()) + ":" +
            pad2(d.getMinutes()) + ":" + pad2(d.getSeconds()) + sign + pad2(Math.floor(off / 60)) + ":" + pad2(off % 60);
    }
    function errText(e) {
        if (!e) return "不明なエラー";
        if (typeof e === "string") return e.slice(0, 300);
        if (e.message && typeof e.message === "string") return (e.code ? e.code + ": " : "") + e.message.slice(0, 300);
        if (e.data && e.data[0] && (e.data[0].code || e.data[0].message)) return (e.data[0].code || "") + " " + (e.data[0].message || "");
        if (e.code) return String(e.code);
        try { return JSON.stringify(e).slice(0, 300); } catch (x) { return String(e); }
    }
    function lsGet(k) { try { return window.localStorage.getItem(k); } catch (e) { return null; } }
    function lsSet(k, v) { try { window.localStorage.setItem(k, v); } catch (e) { /* 使えなくても動く */ } }
    function byJa(a, b) { return String(a).localeCompare(String(b), "ja"); }

    function exists(api) { return !!api && (state.fieldSet === null || state.fieldSet[api] === true); }
    // 「入れた方」の項目は、在ると確かめられたときだけ書く（項目の一覧を読めなければ書かない）
    function editorReady() { return !!state.fieldSet && state.fieldSet[CFG.editorField] === true; }
    function editedAtReady() { return !!state.fieldSet && state.fieldSet[CFG.editedAtField] === true; }
    // 担当を1人に絞っているときは、「入れた方」をその担当に固定する（書き換えられない）。
    // 「すべて」「（担当なし）」のときだけ自由に入れられる（そのとき入っている名前は残す）
    function lockedEditor() { return (state.staff && state.staff !== "__none__") ? state.staff : ""; }
    function syncEditorToStaff() {
        var ge = $("grid-editor"), who = lockedEditor();
        if (who) ge.value = who;
        ge.readOnly = !!who;
        ge.title = who ? "担当で絞っている間は、担当のお名前で記録します（変えるときは担当を「すべて」に）" : "";
    }

    // ---------------------------------------------------------------- 表示の切り替え
    function show(viewId) {
        ["view-message", "view-list", "view-detail"].forEach(function (id) { $(id).hidden = id !== viewId; });
        window.scrollTo(0, 0);
    }
    function fatal(title, body) {
        $("message-title").textContent = title;
        $("message-body").textContent = body || "";
        show("view-message");
    }
    function setNotice(elId, kind, html) {
        var el = $(elId);
        if (!html) { el.hidden = true; el.innerHTML = ""; return; }
        el.className = "notice notice-" + kind;
        el.innerHTML = html;
        el.hidden = false;
    }

    // ---------------------------------------------------------------- 起動
    function boot() {
        var sdk = typeof window.ZOHO !== "undefined" && window.ZOHO && window.ZOHO.embeddedApp;
        var inFrame = false;
        try { inFrame = window.self !== window.top; } catch (e) { inFrame = true; }
        if (!sdk || !inFrame) {
            fatal("CRM の中で開いてください", "この画面は Zoho CRM の「納車行程管理」タブの中で使います。CRM にログインして、タブから開いてください。");
            return;
        }
        var done = false;
        setTimeout(function () {
            if (!done) $("message-body").textContent = "CRM とつながるのに時間がかかっています。タブを開き直してください（作った直後は開き直すと動くことがあります）。";
        }, INIT_TIMEOUT_MS);
        ZOHO.embeddedApp.init().then(function () {
            done = true;
            return start();
        }).catch(function (e) {
            done = true;
            fatal("CRM とつながりませんでした", errText(e));
        });
    }

    async function start() {
        $("message-body").textContent = "ログインしている方を確かめています…";
        try {
            var u = await ZOHO.CRM.CONFIG.getCurrentUser();
            state.user = u && u.users && u.users[0];
        } catch (e) {
            fatal("ログインしている方を読めませんでした", errText(e));
            return;
        }
        if (!state.user || !state.user.id) { fatal("ログインしている方を読めませんでした", ""); return; }
        var prof = state.user.profile && state.user.profile.name;
        state.isAdmin = CFG.adminProfiles.indexOf(prof) !== -1;

        await Promise.all([readEnv(), readFieldMeta()]);

        // 覚えている担当（端末ごと・アカウントごと）
        state.staff = lsGet(storageKey("staff")) || "";
        state.store = state.isAdmin ? (lsGet(storageKey("store")) || "") : "";
        $("store-wrap").hidden = !state.isAdmin;
        // 覚えているページ（v=20261214a。使えなくても未納車一覧で動く）
        var pg = lsGet(storageKey("page"));
        state.page = (pg === "done" || pg === "dash") ? pg : "open";
        fillMonthSelect();
        loadGridPrefs();          // 表の並び替え・列の固定（項目の一覧と管理者かどうかを読んだ後に。無い列の保存値は捨てる）
        $("who").textContent = state.isAdmin ? "管理者（全件）" : (state.user.full_name || "") + " の担当分";
        // 「入れた方」（項目がある環境だけ）。既定は選んでいる担当
        $("grid-editor-wrap").hidden = !editorReady();
        syncEditorToStaff();
        await loadList();
        // 自動の読み直し: 少しずつ見て、3分たっていて止める理由が無ければ読む。画面が見えたらすぐ1回
        setInterval(function () { refreshTick(false); }, CFG.refreshCheckMs || 15000);
        document.addEventListener("visibilitychange", function () { if (!document.hidden) refreshTick(true); });
    }

    function storageKey(name) { return "nousya." + name + "." + (state.user ? state.user.id : ""); }

    // sandbox か本番かを画面の隅に出す（試験の入口）。組織の情報 → 親の画面の URL の順で見る
    async function readEnv() {
        var label = "", type = "";
        try {
            var o = await ZOHO.CRM.CONFIG.getOrgInfo();
            var org = o && (o.org ? o.org[0] : o);
            if (org && org.type) type = String(org.type).toLowerCase();
            if (!type && org && typeof org.sandbox !== "undefined") type = org.sandbox ? "sandbox" : "production";
        } catch (e) { /* 読めなければ URL で見る */ }
        if (!type) {
            var hint = "";
            try { hint = (window.location.ancestorOrigins && window.location.ancestorOrigins.length) ? window.location.ancestorOrigins[0] : ""; } catch (e) { hint = ""; }
            if (!hint) hint = document.referrer || "";
            if (/sandbox/i.test(hint)) type = "sandbox";
            else if (/zoho\./i.test(hint)) type = "production?";
        }
        if (type === "sandbox") label = "sandbox";
        else if (type === "production") label = "本番";
        else if (type === "production?") label = "本番?";
        else label = "環境不明";
        var el = $("env-badge");
        el.textContent = label;
        el.className = "env-badge " + (type === "sandbox" ? "env-sandbox" : (label === "環境不明" ? "env-unknown" : "env-prod"));
        el.hidden = false;
    }

    async function readFieldMeta() {
        try {
            var m = await ZOHO.CRM.META.getFields({ Entity: CFG.module });
            var list = (m && (m.fields || m.data)) || [];
            if (!list.length) return;
            var set = {};
            list.forEach(function (f) { if (f && f.api_name) set[f.api_name] = true; });
            state.fieldSet = set;
        } catch (e) {
            state.fieldSet = null; // 読めなければ対応表を信じる（「入れた方」は書かない）
        }
    }

    // ---------------------------------------------------------------- ① 一覧
    // 一覧（表）で読む項目。表にすべての列を出すので、対応表の項目を全部読む。
    // withNames: 参照（商談データ field16）の名前を参照の先（field16.Deal_Name）で一緒に読む。
    // COQL は参照を id だけで返すため（1台ずつ読まないため）
    function lookupNameKey(api) { var n = CFG.lookupNames && CFG.lookupNames[api]; return n ? api + "." + n : ""; }
    function listFields(withNames) {
        var want = ["id", CFG.ownerField, "Modified_Time", CFG.vehicleField, CFG.customerField, CFG.staffField, CFG.storeField,
            CFG.planField, CFG.doneField, CFG.categoryField, CFG.editorField, CFG.editedAtField];
        if (CFG.onlyEquals) want.push(CFG.onlyEquals.api);
        CFG.fields.forEach(function (f) {
            if (f.api) want.push(f.api);
            if (f.when) Object.keys(f.when).forEach(function (k) { want.push(k); });
        });
        var seen = {}, out = [];
        want.forEach(function (a) { if (a && !seen[a] && (a === "id" || exists(a))) { seen[a] = true; out.push(a); } });
        if (withNames) {
            CFG.fields.forEach(function (f) {
                var k = f.kind === "lookup" && seen[f.api] ? lookupNameKey(f.api) : "";
                if (k && !seen[k]) { seen[k] = true; out.push(k); }
            });
        }
        return out;
    }

    // info.truncated: 上限（MAX_ROWS）で切ったか（v=20261214a から state.truncated は読んだ側が入れる。
    // ダッシュボードが2つの一覧を読むので、読むたびに state を書き換えない）
    async function coqlAll(where, withNames, info) {
        var cols = listFields(withNames).join(", ");
        var out = [], offset = 0;
        if (info) info.truncated = false;
        while (true) {
            var q = "select " + cols + " from " + CFG.module + " where " + where + " order by id asc limit " + offset + ", " + PAGE;
            var res = await ZOHO.CRM.API.coql({ select_query: q });
            if (res && Array.isArray(res.data)) {
                out = out.concat(res.data);
                if (res.info && res.info.more_records) {
                    offset += PAGE;
                    if (offset >= MAX_ROWS) { if (info) info.truncated = true; break; }
                    continue;
                }
                break;
            }
            if (res && typeof res === "object" && (res.code || res.status === "error" || res.message)) throw res;
            // 0 件（204）と言えるのは、先頭のページで中身の無い応答が返ったときだけ。
            // 2ページ目以降で data が無いのは想定外なので、欠けた一覧を出さずに止める
            if (offset === 0 && isEmptyResponse(res)) break;
            throw new Error("一覧の応答が想定外の形でした（" + (offset / PAGE + 1) + " ページ目）");
        }
        return out;
    }
    function isEmptyResponse(res) {
        if (res === null || res === undefined || res === "") return true;
        if (typeof res !== "object") return false;
        if (res.status === 204 || res.status === "204") return true;
        return Object.keys(res).length === 0;
    }

    // forceDash: ダッシュボードで、未納車一覧の行を使い回さずに読む（「読み直す」）
    async function loadList(forceDash) {
        var seq = ++state.listSeq;
        state.viewSeq++;          // 開きかけの1台の結果は捨てる
        // 位置と選んでいるセルを控える（読み直した後に同じ所を見せる）。1台の画面から戻るときは、
        // 「開く」の前に控えた位置を使う（ここでは一覧が隠れていて測れないため）
        var keepPos = $("view-list").hidden ? state.listPos : captureListPos();
        state.listPos = null;
        state.cur = null;
        state.listLoading = true;
        show("view-list");
        applyPageChrome();
        setNotice("list-notice", "", "");
        $("count").textContent = "";
        var isDash = state.page === "dash";
        $(isDash ? "dash" : "list").innerHTML = "<div class='loading'>読み込んでいます…</div>";
        var got;
        try {
            got = isDash ? await fetchDash(forceDash === true) : await fetchRows();
        } catch (e) {
            if (seq !== state.listSeq) return;
            state.listLoading = false;
            state.listStale = true;
            $(isDash ? "dash" : "list").innerHTML = "";
            setNotice("list-notice", "error", (isDash ? "ダッシュボードの数字を" : "一覧を") + "読めませんでした（" + esc(errText(e)) + "）。「読み直す」を押すか、タブを開き直してください。");
            return;
        }
        if (seq !== state.listSeq) return; // 後から始まった読み込み・1台の画面がある
        state.listLoading = false;
        if (isDash) {
            // ダッシュボードは読むだけ（表の行・入力の状態は持たない）
            state.dash = got;
            state.rows = [];
            state.meta = {};
            state.listStale = false;
            markRefreshed();
            fillSelectors();
            var dw = [];
            if (!got.exServer) dw.push("売却区分（一般）の絞り込みを CRM 側でできなかったため、読んだ後に外しています。");
            if (got.truncated) dw.push("台数が多いため、先頭の " + MAX_ROWS + " 台だけで数えています。");
            if (dw.length) setNotice("list-notice", "warn", dw.map(esc).join("<br>"));
            renderList();
            return;
        }
        state.namesInList = got.names;
        state.taskSum = got.tasks;
        state.truncated = got.truncated;
        state.rows = got.rows;
        if (got.page === "open") state.openCache = { rows: got.rows, at: Date.now(), exServer: got.exServer, truncated: got.truncated };
        state.rows.forEach(function (r) { r.__gen = seq; });
        state.meta = {};          // 表の行ごとの入力・保存の状態（読み直したら空にする。未保存があれば先に画面で確かめている）
        state.listStale = false;
        markRefreshed();
        fillSelectors();
        var warns = [];
        if (!state.namesInList) warns.push("商談データ（商談名）を一覧では読めませんでした（「—」と表示）。1台の画面では表示します。");
        if (!got.exServer) warns.push("売却区分（一般）の絞り込みを CRM 側でできなかったため、読んだ後に外しています。");
        if (taskCfg() && !state.taskSum) warns.push("タスクを一覧では読めませんでした（「—」と表示）。1台の画面で確かめてください。");
        if (warns.length) setNotice("list-notice", "warn", warns.map(esc).join("<br>"));
        renderList();
        restoreListPos(keepPos);
    }

    // 一覧の行を読む（手動の読み直し・自動の読み直し・ダッシュボードで共通）
    //   opts.page : "open"（未納車。既定は表示中のページ）/ "done"（納車済み）
    //   opts.range: 納車済みの納車日の範囲 { from, to }（"YYYY-MM-DD"）か { nodate: true }。既定は選んでいる月
    //   opts.tasks: false ならタスクを読まない（ダッシュボード）／ opts.names: false なら商談名を読まない
    async function fetchRows(opts) {
        opts = opts || {};
        var page = opts.page || (state.page === "done" ? "done" : "open");
        var notDone = "(" + CFG.doneField + " = false)";
        // 管理者は全件。ほかは担当者（Owner）で絞る。絞り込みが通らなくても全件から手元で絞ることはしない
        // （上限で切れて自分の車が黙って落ちるため）。エラーとして出す
        var ownerCond = state.isAdmin ? "" : CFG.ownerField + " = '" + String(state.user.id).replace(/[^0-9]/g, "") + "'";
        // 売却区分が「一般」のものだけを出す（2026-12-01 先方の指示。空・ＡＡ・リース・業者・社割は出さない）
        var ex = CFG.onlyEquals, exCond = "";
        if (ex && exists(ex.api)) {
            var lit = String(ex.value).replace(/'/g, "\\'");
            exCond = ex.api + " = '" + lit + "'";
        }
        var range = null, df = CFG.deliveredField;
        if (page === "done") {
            if (!df || !exists(df)) throw new Error("納車日の項目（" + (df || "未設定") + "）が CRM にありません");
            range = opts.range || doneRange(state.doneMonth || monthKey(0));
        }
        function whereOf(withEx) {
            if (page !== "done") {
                // 未納車一覧は v=20261201c までと同じ条件の文字のまま（変えていない）
                var w = state.isAdmin ? notDone : notDone + " and " + ownerCond;
                return w + (withEx && exCond ? " and " + exCond : "");
            }
            // 納車済み: 納車完了 = オン ＋ 担当者 ＋ 一般 ＋ 納車日。COQL は1組の括弧に条件2つまでなので、2つずつ入れ子にする
            // （docs/knowledge/2026-11-18-coql-three-and-conditions-need-nested-parens.md）
            var conds = ["(" + CFG.doneField + " = true)"];
            if (ownerCond) conds.push(ownerCond);
            if (withEx && exCond) conds.push(exCond);
            // 「納車日が空」は成約日のある車だけ（12/14 本番: 納車日が空の納車済み 2,763 台のうち 2,724 台は成約日も空の古い車。
            // 納車日は 2026-11 から入っている。古い車まで出すと重く、直す相手でもないので外す）
            if (range.nodate) { conds.push(df + " is null"); conds.push(CFG.contractField + " is not null"); }
            else conds.push("(" + df + " >= '" + range.from + "' and " + df + " <= '" + range.to + "')");
            return andNest(conds);
        }
        // 読み方は順に試す: ①商談名も・一般の絞り込みも CRM で ②商談名を外す ③一般の絞り込みを手元で ④両方とも外す。
        // 外したものは表示（「—」）と手元の絞り込みで補うので、行の絞り込み（納車完了・担当者・納車日）は同じで車は欠けない
        var tries = [{ n: true, x: true }, { n: false, x: true }, { n: true, x: false }, { n: false, x: false }];
        if (!exCond) tries = [{ n: true, x: false }, { n: false, x: false }];
        if (opts.names === false) tries = tries.filter(function (t) { return !t.n; });
        var rows = null, used = null, lastErr = null, info = {};
        for (var i = 0; i < tries.length; i++) {
            try {
                rows = await coqlAll(whereOf(tries[i].x), tries[i].n, info);
                used = tries[i];
                break;
            } catch (e) { lastErr = e; }
        }
        if (!used) throw lastErr;
        rows = rows.filter(function (r) {
            if (excludedRow(r)) return false;
            if (page !== "done") return !normBool(r[CFG.doneField]);
            if (range.nodate && !dateOnly(r[CFG.contractField])) return false;
            return normBool(r[CFG.doneField]) && inRange(dateOnly(r[df]), range);
        });
        // タスク（未完了の件数・いちばん近い期限）。読めなくても車の一覧は出す（列は「—」）
        var tasks = null;
        if (opts.tasks !== false) { try { tasks = await fetchTaskSummary(rows); } catch (eTask) { tasks = null; } }
        return { rows: rows, names: used.n, exServer: !exCond || used.x, tasks: tasks, truncated: !!info.truncated, page: page };
    }
    // 条件を2つずつ括弧で入れ子にして and でつなぐ（a and (b and (c and d))）
    function andNest(list) {
        if (list.length === 1) return list[0];
        return "(" + list[0] + " and " + andNest(list.slice(1)) + ")";
    }

    // ---- 月（納車済み一覧の月の選択・ダッシュボードの今月・先月）
    // monthKey(0) = 今月、1 = 先月 …（"YYYY-MM"）
    function monthKey(back) {
        var d = new Date(), y = d.getFullYear(), m = d.getMonth() - back;
        while (m < 0) { m += 12; y--; }
        return y + "-" + pad2(m + 1);
    }
    function monthLast(key) {
        var p = key.split("-").map(Number);
        return key + "-" + pad2(new Date(p[0], p[1], 0).getDate());
    }
    function monthLabel(key) { var p = key.split("-").map(Number); return p[0] + "年" + p[1] + "月"; }
    function doneRange(key) {
        if (key === "__nodate__") return { nodate: true };
        return { from: key + "-01", to: monthLast(key) };
    }
    function inRange(d, range) {
        if (!range) return true;
        if (range.nodate) return !d;
        return !!d && d >= range.from && d <= range.to;
    }
    // 納車済み一覧の月の選択欄: 今月・先月 … 12か月前、最後に「納車日が空」
    function fillMonthSelect() {
        var sel = $("month-select"), h = "";
        for (var i = 0; i <= 12; i++) {
            var k = monthKey(i);
            var lb = i === 0 ? "今月（" + monthLabel(k) + "）" : i === 1 ? "先月（" + monthLabel(k) + "）" : monthLabel(k);
            h += "<option value='" + k + "'>" + esc(lb) + "</option>";
        }
        h += "<option value='__nodate__'>納車日が空（成約日あり）</option>";
        sel.innerHTML = h;
        if (!state.doneMonth) state.doneMonth = monthKey(0);
        sel.value = state.doneMonth;
        if (sel.value !== state.doneMonth) { state.doneMonth = monthKey(0); sel.value = state.doneMonth; }
    }

    // ---- ページの切り替え（v=20261214a）
    var PAGE_NAMES = { open: "未納車一覧", done: "納車済み一覧", dash: "ダッシュボード" };
    // 表示中のページに合わせて、タブ・月の選択・「入れた方」・表とダッシュボードの入れ物を出し分ける
    function applyPageChrome() {
        var pg = state.page;
        document.querySelectorAll("#page-tabs .tab").forEach(function (b) {
            var on = b.getAttribute("data-page") === pg;
            b.classList.toggle("on", on);
            b.setAttribute("aria-selected", on ? "true" : "false");
        });
        $("month-wrap").hidden = pg !== "done";
        $("grid-editor-wrap").hidden = !editorReady() || pg === "dash";
        $("list").hidden = pg === "dash";
        $("dash").hidden = pg !== "dash";
        if (pg === "dash") $("grid-status").hidden = true;
        var q = pg === "open" ? state.quick : null;
        $("quick-wrap").hidden = !q;
        $("quick-label").textContent = q ? q.label : "";
        state.sort = (pg === "open" || pg === "done") ? (state.sorts[pg] || null) : null;
    }
    // タブを押した・ダッシュボードのカードから移る。未保存の入力があれば先に画面の中で知らせる（表の入力の状態は読み直すと消えるため）
    function switchPage(pg, quick, month) {
        if (!PAGE_NAMES[pg]) return;
        guardLeave(function () {
            state.page = pg;
            state.quick = pg === "open" ? (quick || null) : null;
            if (month) { state.doneMonth = month; $("month-select").value = month; }
            lsSet(storageKey("page"), pg);
            loadList();
        }, PAGE_NAMES[pg] + "へ移る");
    }
    // 一覧から外す車両か（売却区分が「一般」でない）。CRM 側で絞れなかったときもここで外す
    function excludedRow(r) {
        var ex = CFG.onlyEquals;
        if (!ex || !exists(ex.api)) return false;
        return String(norm(r[ex.api]) || "").trim() !== ex.value;
    }

    // ---------------------------------------------------------------- タスク（CRM 標準の Tasks）
    // 受注車両にひも付いた未完了のタスクを COQL で読み、車ごとに件数といちばん近い期限にまとめる。
    // 台数にかかわらず What_Id in (50台ずつ) で読む（実測: in は 50 個まで）。同時に読むのは数本まで（config の parallel、既定 3）。
    // どれも 200 件ずつ。受注車両ひも付きの未完了をまとめて読む形は、ほかの車のタスクが多いと上限に当たって全車「—」に
    // なるので採らない（v=20261120l で外した）
    function taskCfg() { return CFG.tasks || null; }
    function idOnly(v) { return String(v || "").replace(/[^0-9]/g, ""); }
    async function coqlPaged(base, cap) {
        var out = [], offset = 0;
        while (true) {
            var res = await ZOHO.CRM.API.coql({ select_query: base + " limit " + offset + ", " + PAGE });
            if (res && Array.isArray(res.data)) {
                out = out.concat(res.data);
                if (res.info && res.info.more_records) {
                    offset += PAGE;
                    if (offset >= cap) throw new Error("タスクが多すぎて読み切れません");
                    continue;
                }
                return out;
            }
            if (res && typeof res === "object" && (res.code || res.status === "error" || res.message)) throw res;
            if (offset === 0 && isEmptyResponse(res)) return out;
            throw new Error("タスクの応答が想定外の形でした");
        }
    }
    async function fetchTaskSummary(rows) {
        var T = taskCfg();
        if (!T) return null;
        var want = {}, ids = [];
        rows.forEach(function (r) { var i = idOnly(r.id); if (i && !want[i]) { want[i] = true; ids.push(i); } });
        // 読んだ車は 0 件でも入れておく（後から一覧に増えた車は、読み直すまで「—」と出すため）
        var sum = {};
        ids.forEach(function (i) { sum[i] = { n: 0, due: "" }; });
        if (!ids.length) return sum;
        var open = "Status != '" + T.doneStatus.replace(/'/g, "") + "'";
        var cols = "select id, What_Id, Due_Date from " + T.module + " where ";
        var inMax = T.inMax || 50;
        var queries = [];
        for (var i = 0; i < ids.length; i += inMax) {
            var part = ids.slice(i, i + inMax).map(function (x) { return "'" + x + "'"; }).join(", ");
            queries.push(cols + "(What_Id in (" + part + ") and " + open + ") order by id asc");
        }
        // 同時に parallel 本まで。1本でも失敗したら残りは読まずに失敗にする（列は「—」か前回の値）
        var results = new Array(queries.length), next = 0, failed = false;
        async function worker() {
            while (!failed && next < queries.length) {
                var k = next++;
                try { results[k] = await coqlPaged(queries[k], MAX_ROWS); }
                catch (e) { failed = true; throw e; }
            }
        }
        var workers = [];
        for (var w = 0; w < Math.min(T.parallel || 3, queries.length); w++) workers.push(worker());
        await Promise.all(workers);
        var tasks = [];
        results.forEach(function (r) { tasks = tasks.concat(r || []); });
        tasks.forEach(function (t) {
            var w = t.What_Id, wid = idOnly(w && typeof w === "object" ? w.id : w);
            if (!wid || !want[wid]) return;
            var s = sum[wid] || (sum[wid] = { n: 0, due: "" });
            s.n++;
            var d = dateOnly(t.Due_Date);
            if (d && (!s.due || d < s.due)) s.due = d;
        });
        return sum;
    }
    // 説明（Description）の先頭行の「担当: 名前」から誰の分かを読む
    function taskWho(desc) {
        var first = String(desc || "").split(/\r?\n/)[0];
        var mt = /^\s*担当\s*[:：]\s*(.*)$/.exec(first);
        return mt ? mt[1].trim() : "";
    }
    // 表・カードに出す「N 件／期限」。読めなければ「—」（読んでいない車も）、0 件は空
    function taskSumOf(id) {
        if (!state.taskSum) return null;
        return state.taskSum[idOnly(id)] || null;
    }
    function taskSumText(id) {
        var s = taskSumOf(id);
        if (!s) return "—";
        if (!s.n) return "";
        return s.n + " 件" + (s.due ? "／" + fmtSlash(s.due) : "");
    }
    function taskOverdue(id) {
        var s = taskSumOf(id);
        return !!(s && s.n && s.due && s.due < todayStr());
    }

    function fillSelectors() {
        var staffSet = {}, storeSet = {}, hasNoStaff = false;
        // ダッシュボードは未納車と納車済み（今月・先月）の行から選択肢を作る
        var src = state.page === "dash" && state.dash ? state.dash.open.concat(state.dash.done) : state.rows;
        src.forEach(function (r) {
            var s = norm(r[CFG.staffField]).trim();
            if (s) staffSet[s] = true; else hasNoStaff = true;
            var st = norm(r[CFG.storeField]).trim();
            if (st) storeSet[st] = true;
        });
        var sel = $("staff-select");
        var staffList = Object.keys(staffSet).sort(byJa);
        var html = "<option value=''>すべて</option>";
        staffList.forEach(function (s) { html += "<option value='" + esc(s) + "'>" + esc(s) + "</option>"; });
        if (hasNoStaff) html += "<option value='__none__'>（担当なし）</option>";
        // 覚えている担当が今の一覧に居なくても、選んだままにする（0 台と出す）
        if (state.staff && state.staff !== "__none__" && !staffSet[state.staff]) html += "<option value='" + esc(state.staff) + "'>" + esc(state.staff) + "（0台）</option>";
        sel.innerHTML = html;
        sel.value = state.staff;
        if (sel.value !== state.staff) { state.staff = ""; sel.value = ""; }
        $("staff-names").innerHTML = staffList.map(function (s) { return "<option value='" + esc(s) + "'></option>"; }).join("");

        if (state.isAdmin) {
            var ss = $("store-select"), storeList = Object.keys(storeSet).sort(byJa);
            var sh = "<option value=''>すべての店舗</option>";
            storeList.forEach(function (s) { sh += "<option value='" + esc(s) + "'>" + esc(s) + "</option>"; });
            ss.innerHTML = sh;
            ss.value = state.store;
            if (ss.value !== state.store) { state.store = ""; ss.value = ""; }
        }
    }

    function progressOf(r) {
        var n = 0, m = 0;
        CFG.fields.forEach(function (f) {
            if (!f.count || !exists(f.api)) return;
            if (f.when) {
                var ok = Object.keys(f.when).every(function (k) { return f.when[k].indexOf(norm(r[k])) !== -1; });
                if (!ok) return;
            }
            m++;
            var v = f.kind === "date" ? dateOnly(r[f.api]) : norm(r[f.api]);
            if (v === "" || v === false) return;
            if (!f.done || f.done.length === 0 || f.done.indexOf(v) !== -1) n++;
        });
        return { n: n, m: m };
    }

    // 担当・店舗の選択欄で絞る（一覧・ダッシュボードで共通）
    function passFilter(r) {
        var s = norm(r[CFG.staffField]).trim();
        if (state.staff === "__none__") { if (s) return false; }
        else if (state.staff && s !== state.staff) return false;
        if (state.isAdmin && state.store && norm(r[CFG.storeField]).trim() !== state.store) return false;
        return true;
    }
    // ダッシュボードのカードから移ったときの絞り込み（未納車一覧だけ。表の上の「解除」で外す）
    function passQuick(r, q) {
        if (!q) return true;
        var plan = dateOnly(r[CFG.planField]);
        if (q.key === "planMonth") return !!plan && plan.slice(0, 7) === monthKey(0);
        if (q.key === "overdue") return !!plan && plan < todayStr();
        if (q.key === "noPlan") return !plan;
        if (q.key.indexOf("stage:") === 0) return stageKeyOf(stageValueOf(r)) === q.key.slice(6);
        return true;
    }
    function filteredRows() {
        var q = state.page === "open" ? state.quick : null;
        var list = state.rows.filter(function (r) { return passFilter(r) && passQuick(r, q); });
        // 見出しで選んだ並び（v=20261201d）。値は並べるこの時に一度だけ取る（入力のたびに行は動かない）。
        // 同じ値どうし・並びを選んでいないときは元の並び（未納車は納車予定 → 顧客名、納車済みは納車日の新しい順 → 顧客名）
        var sc = sortCol(), dir = sc ? state.sort.dir : 0, doneList = state.page === "done", df = CFG.deliveredField;
        var keyed = list.map(function (r) { return { r: r, k: sc ? sortValue(sc, r) : null }; });
        keyed.sort(function (x, y) {
            if (sc) { var d = cmpSort(x.k, y.k, dir); if (d) return d; }
            var a = x.r, b = y.r;
            if (doneList) {
                var da = dateOnly(a[df]), db = dateOnly(b[df]);
                if (da && !db) return -1;
                if (!da && db) return 1;
                if (da !== db) return da > db ? -1 : 1;
                return byJa(norm(a[CFG.customerField]), norm(b[CFG.customerField]));
            }
            var pa = dateOnly(a[CFG.planField]), pb = dateOnly(b[CFG.planField]);
            if (pa && !pb) return -1;
            if (!pa && pb) return 1;
            if (pa !== pb) return pa < pb ? -1 : 1;
            return byJa(norm(a[CFG.customerField]), norm(b[CFG.customerField]));
        });
        return keyed.map(function (x) { return x.r; });
    }

    function renderList() {
        if (state.page === "dash") {
            // ダッシュボード（読むだけ）。表の選択・編集の状態は持たない
            state.gridMode = false;
            state.gridView = [];
            state.active = null;
            state.editing = null;
            $("grid-status").hidden = true;
            renderDash();
            return;
        }
        var rows = filteredRows(), today = todayStr(), doneList = state.page === "done";
        $("count").textContent = rows.length + " 台";
        if (state.truncated) setNotice("list-notice", "warn", "台数が多いため、先頭の " + MAX_ROWS + " 台だけを読んでいます。");
        state.gridMode = isWide();
        $("grid-status").hidden = !state.gridMode;
        state.gridView = [];
        state.active = null;
        state.editing = null;
        if (!rows.length) {
            var none = !doneList ? (state.quick ? "この絞り込みに当たる未納車はありません。" : "未納車はありません。")
                : (state.doneMonth === "__nodate__" ? "納車日が空の納車済みの車はありません。" : "この月に納車した車はありません。");
            $("list").innerHTML = "<div class='empty'>" + esc(none) + "</div>";
            return;
        }
        $("list").classList.toggle("list-grid", state.gridMode);
        if (state.gridMode) { renderGrid(rows); return; }
        var h = "";
        rows.forEach(function (r) {
            var p = progressOf(r), plan = dateOnly(r[CFG.planField]);
            var left = "", leftCls = "";
            if (doneList) {
                // 納車済み一覧は納車日を出す（残り日数は出さない）
            } else if (plan) {
                var d = daysBetween(today, plan);
                if (d > 0) { left = "あと " + d + " 日"; leftCls = d <= 7 ? "soon" : ""; }
                else if (d === 0) { left = "今日"; leftCls = "soon"; }
                else { left = (-d) + " 日過ぎ"; leftCls = "over"; }
            }
            var pct = p.m ? Math.round(p.n / p.m * 100) : 0;
            var sub = [];
            if (state.staff === "" || state.isAdmin) sub.push("担当 " + (norm(r[CFG.staffField]) || "なし"));
            if (state.isAdmin) sub.push(norm(r[CFG.storeField]) || "店舗なし");
            var tt = taskCfg() ? taskSumText(r.id) : "";
            var chg = state.flashChanged && state.flashChanged[r.id] && Object.keys(state.flashChanged[r.id]).some(function (k) { return state.flashChanged[r.id][k] > Date.now(); }) ? " car-changed" : "";
            h += "<button type='button' class='car" + chg + "' data-id='" + esc(r.id) + "'>" +
                "<div class='car-head'><span class='car-name'>" + esc(norm(r[CFG.customerField]) || "（顧客名なし）") + "</span>" +
                "<span class='car-model'>" + esc(norm(r[CFG.vehicleField])) + "</span></div>" +
                (doneList
                    ? "<div class='car-plan'>納車日 <b>" + esc(dateOnly(r[CFG.deliveredField]) ? fmtDate(r[CFG.deliveredField]) : "未入力") + "</b></div>"
                    : "<div class='car-plan'>納車予定 <b>" + esc(plan ? fmtDate(plan) : "未定") + "</b>" +
                      (left ? " <span class='left " + leftCls + "'>" + esc(left) + "</span>" : "") + "</div>") +
                "<div class='car-prog'>" + stageChip(stageValueOf(r)) + "<span class='pbar'><span style='width:" + pct + "%'></span></span>" +
                "<span class='prog-num'>" + p.n + "/" + p.m + "</span></div>" +
                (tt ? "<div class='car-task" + (taskOverdue(r.id) ? " over" : "") + "'>タスク " + esc(tt) + (taskOverdue(r.id) ? "（期限切れ）" : "") + "</div>" : "") +
                (sub.length ? "<div class='car-sub'>" + esc(sub.join("　")) + "</div>" : "") +
                "</button>";
        });
        $("list").innerHTML = h;
    }

    // ---------------------------------------------------------------- 納車ステージのチップ（v=20261214a）
    // 色は js/config.js の stageColors（本番の Zoho の選択肢の色）。transparent・色の無い値は枠線だけ。
    // stageWhiteText の色は文字を白に
    function stageApi() { return CFG.stageField && exists(CFG.stageField) ? CFG.stageField : ""; }
    function stripSp(x) { return String(x === null || x === undefined ? "" : x).replace(/[\s　]/g, ""); }
    function stageOptions() {
        var f = CFG.stageField ? fieldOf(CFG.stageField) : null;
        return (f && f.options && f.options.length) ? f.options : Object.keys(CFG.stageColors || {});
    }
    // 行の納車ステージ（表で入れている未保存の値も含む）
    function stageValueOf(r) {
        var a = stageApi();
        return a ? String(norm(mergedRow(r)[a])).trim() : "";
    }
    // 選択肢の名前にそろえる（空白の違いは同じと見る）。空は ""、選択肢に無い値はそのまま
    function stageKeyOf(v) {
        v = String(v || "").trim();
        if (!v) return "";
        var opts = stageOptions(), sv = stripSp(v);
        for (var i = 0; i < opts.length; i++) if (stripSp(opts[i]) === sv) return opts[i];
        return v;
    }
    function stageStyle(name) {
        var bg = (CFG.stageColors || {})[stageKeyOf(name)] || "";
        if (!/^#[0-9a-fA-F]{3,8}$/.test(bg)) return { plain: true, bg: "", fg: "" };   // transparent・未設定は枠線だけ
        var white = (CFG.stageWhiteText || []).indexOf(stageKeyOf(name)) !== -1;
        return { plain: false, bg: bg, fg: white ? "#fff" : "#222" };
    }
    function stageChip(v) {
        v = String(v || "").trim();
        if (!v) return "";
        var s = stageStyle(v);
        var style = s.plain ? "" : " style='background:" + s.bg + ";border-color:" + s.bg + ";color:" + s.fg + "'";
        return "<span class='stage-chip" + (s.plain ? " stage-plain" : "") + "'" + style + " title='納車ステージ'>" + esc(v) + "</span>";
    }

    // ---------------------------------------------------------------- ③ ダッシュボード（読むだけ。v=20261214a）
    // 元の行は 未納車（未納車一覧と同じ条件。未納車一覧を3分以内に読んでいればその行を使い回す）と
    // 納車済みの先月1日〜今月末（納車日で）の2つ。担当・店舗の選択欄で手元で絞って数える
    async function fetchDash(force) {
        var c = state.openCache, open, openAt, exOpen, trOpen;
        if (!force && c && Date.now() - c.at < refreshEvery()) {
            open = c.rows; openAt = c.at; exOpen = c.exServer; trOpen = c.truncated;
        } else {
            var go = await fetchRows({ page: "open", tasks: false, names: false });
            open = go.rows; openAt = Date.now(); exOpen = go.exServer; trOpen = go.truncated;
            state.openCache = { rows: open, at: openAt, exServer: exOpen, truncated: trOpen };
        }
        var gd = await fetchRows({ page: "done", range: { from: monthKey(1) + "-01", to: monthLast(monthKey(0)) }, tasks: false, names: false });
        return { open: open, openAt: openAt, done: gd.rows, doneAt: Date.now(), exServer: exOpen && gd.exServer, truncated: trOpen || gd.truncated };
    }
    function stampText(t) {
        if (!t) return "";
        var d = new Date(t);
        return (d.getMonth() + 1) + "/" + d.getDate() + " " + hhmm(t) + " 時点";
    }
    // 数える（担当・店舗の選択欄で絞った後）。日付は端末の今日で見る
    function dashNumbers() {
        var D = state.dash, today = todayStr(), thisM = monthKey(0), lastM = monthKey(1);
        var df = CFG.deliveredField, lf = CFG.leadDaysField;
        // 未納車一覧で保存して納車完了にした車は、読み直すまで行に残るので、ここでも外す
        var open = D.open.filter(function (r) { return passFilter(r) && !normBool(r[CFG.doneField]); });
        var done = D.done.filter(passFilter);
        var n = { open: open.length, planMonth: 0, overdue: 0, noPlan: 0, doneThis: 0, doneLast: 0, leadSum: 0, leadN: 0, stages: {}, groups: {} };
        var byStore = state.isAdmin, gField = byStore ? CFG.storeField : CFG.staffField;
        open.forEach(function (r) {
            var plan = dateOnly(r[CFG.planField]);
            var pm = !!plan && plan.slice(0, 7) === thisM, ov = !!plan && plan < today;
            if (pm) n.planMonth++;
            if (ov) n.overdue++;
            if (!plan) n.noPlan++;
            var sk = stageKeyOf(norm(r[CFG.stageField]));
            n.stages[sk] = (n.stages[sk] || 0) + 1;
            var g = norm(r[gField]).trim();
            var G = n.groups[g] || (n.groups[g] = { open: 0, planMonth: 0, overdue: 0 });
            G.open++; if (pm) G.planMonth++; if (ov) G.overdue++;
        });
        done.forEach(function (r) {
            var d = dateOnly(r[df]);
            if (!d) return;
            if (d.slice(0, 7) === thisM) {
                n.doneThis++;
                var v = lf && exists(lf) ? parseFloat(norm(r[lf])) : NaN;
                if (!isNaN(v)) { n.leadSum += v; n.leadN++; }
            } else if (d.slice(0, 7) === lastM) n.doneLast++;
        });
        n.groupLabel = byStore ? "店舗" : "担当";
        return n;
    }
    function renderDash() {
        var D = state.dash, box = $("dash");
        if (!D) { box.innerHTML = ""; return; }
        var n = dashNumbers(), atO = stampText(D.openAt), atD = stampText(D.doneAt);
        $("count").textContent = "";
        function card(label, value, unit, opts) {
            opts = opts || {};
            var tag = opts.nav ? "button type='button'" : "div";
            var endTag = opts.nav ? "button" : "div";
            return "<" + tag + " class='dcard" + (opts.cls ? " " + opts.cls : "") + (opts.nav ? " dcard-nav" : "") + "'" +
                (opts.nav ? " data-nav='" + esc(opts.nav) + "' title='押すと一覧で見る'" : "") + ">" +
                "<span class='dcard-label'>" + esc(label) + "</span>" +
                "<span class='dcard-num'>" + esc(value) + "<small>" + esc(unit) + "</small></span>" +
                (opts.sub ? "<span class='dcard-sub'>" + esc(opts.sub) + "</span>" : "") +
                "<span class='dcard-at'>" + esc(opts.at || "") + "</span></" + endTag + ">";
        }
        var h = "<div class='dash-cards'>";
        h += card("未納車", n.open, " 台", { at: atO, nav: "open" });
        h += card("納車予定が今月", n.planMonth, " 台", { at: atO, nav: "q:planMonth", sub: monthLabel(monthKey(0)) });
        h += card("予定を過ぎたのに未納車", n.overdue, " 台", { at: atO, nav: "q:overdue", cls: n.overdue ? "dcard-alert" : "", sub: "納車予定日が今日より前" });
        h += card("納車予定が空", n.noPlan, " 台", { at: atO, nav: "q:noPlan" });
        h += "</div>";

        // 今月と先月の納車済みを並べて比べる（棒の長さは2つのうち大きい方を100%）
        var mx = Math.max(n.doneThis, n.doneLast, 1);
        function cmpRow(label, v, key, cls) {
            return "<button type='button' class='dcmp-row dcard-nav' data-nav='done:" + key + "' title='押すと納車済み一覧で見る'>" +
                "<span class='dcmp-label'>" + esc(label) + "</span>" +
                "<span class='dbar'><span class='dbar-fill " + cls + "' style='width:" + Math.round(v / mx * 100) + "%'></span></span>" +
                "<span class='dcmp-num'>" + v + "<small> 台</small></span></button>";
        }
        var lead = n.leadN ? (Math.round(n.leadSum / n.leadN * 10) / 10) : null;
        h += "<div class='dash-row'>";
        h += "<section class='dsec'><h2>納車済み（今月と先月）</h2>" +
            cmpRow("今月（" + monthLabel(monthKey(0)) + "）", n.doneThis, monthKey(0), "dbar-this") +
            cmpRow("先月（" + monthLabel(monthKey(1)) + "）", n.doneLast, monthKey(1), "dbar-last") +
            "<div class='dcard-at'>" + esc(atD) + "（納車完了がオンで、納車日がその月の車）</div></section>";
        h += card("今月の納車済みの平均「成約から納車日数」", lead === null ? "—" : String(lead), lead === null ? "" : " 日",
            { at: atD, nav: "done:" + monthKey(0), sub: n.leadN ? n.leadN + " 台の平均（値が入っている車だけ）" : "値が入っている車がありません" });
        h += "</div>";

        // 未納車のステージ別（ステージの色の棒。空は「未選択」）
        var opts = stageOptions(), keys = opts.slice();
        Object.keys(n.stages).forEach(function (k) { if (k && keys.indexOf(k) === -1) keys.push(k); });
        keys.push("");
        var smx = 1;
        keys.forEach(function (k) { smx = Math.max(smx, n.stages[k] || 0); });
        h += "<section class='dsec'><h2>未納車のステージ別台数</h2><div class='dstages'>";
        keys.forEach(function (k) {
            var v = n.stages[k] || 0, s = k ? stageStyle(k) : { plain: false, bg: "#c9d1dc" };
            var fill = s.plain ? "background:#fff;border:1px solid #9aa5b5" : "background:" + s.bg;
            h += "<button type='button' class='dstage dcard-nav' data-nav='q:stage:" + esc(k) + "' title='押すと未納車一覧で見る'>" +
                "<span class='dstage-label'>" + esc(k || "未選択") + "</span>" +
                "<span class='dbar'><span class='dbar-fill' style='width:" + Math.round(v / smx * 100) + "%;" + fill + "'></span></span>" +
                "<span class='dcmp-num'>" + v + "<small> 台</small></span></button>";
        });
        h += "</div><div class='dcard-at'>" + esc(atO) + "</div></section>";

        // 店舗別（管理者）・担当別
        var gk = Object.keys(n.groups).sort(function (a, b) {
            var d = n.groups[b].open - n.groups[a].open;
            if (d) return d;
            if (!a) return 1; if (!b) return -1;
            return byJa(a, b);
        });
        h += "<section class='dsec'><h2>" + esc(n.groupLabel) + "別の未納車</h2>";
        if (!gk.length) h += "<div class='empty'>未納車はありません。</div>";
        else {
            h += "<table class='dtable'><thead><tr><th>" + esc(n.groupLabel) + "</th><th>未納車</th><th>今月の納車予定</th><th>予定過ぎ</th></tr></thead><tbody>";
            var tot = { open: 0, planMonth: 0, overdue: 0 };
            gk.forEach(function (g) {
                var G = n.groups[g];
                tot.open += G.open; tot.planMonth += G.planMonth; tot.overdue += G.overdue;
                h += "<tr><td>" + esc(g || "（" + n.groupLabel + "なし）") + "</td><td class='num'>" + G.open + "</td><td class='num'>" + G.planMonth +
                    "</td><td class='num" + (G.overdue ? " dover" : "") + "'>" + G.overdue + "</td></tr>";
            });
            h += "</tbody><tfoot><tr><td>合計</td><td class='num'>" + tot.open + "</td><td class='num'>" + tot.planMonth +
                "</td><td class='num" + (tot.overdue ? " dover" : "") + "'>" + tot.overdue + "</td></tr></tfoot></table>";
        }
        h += "<div class='dcard-at'>" + esc(atO) + "</div></section>";
        box.innerHTML = h;
    }
    // ダッシュボードのカードを押した: その条件で一覧へ移る
    function dashNav(nav) {
        if (!nav) return;
        if (nav === "open") { switchPage("open"); return; }
        if (nav.indexOf("done:") === 0) { switchPage("done", null, nav.slice(5)); return; }
        if (nav.indexOf("q:") === 0) {
            var key = nav.slice(2), label = "";
            if (key === "planMonth") label = "納車予定が今月";
            else if (key === "overdue") label = "予定を過ぎたのに未納車";
            else if (key === "noPlan") label = "納車予定が空";
            else if (key.indexOf("stage:") === 0) label = "納車ステージ「" + (key.slice(6) || "未選択") + "」";
            switchPage("open", { key: key, label: label });
        }
    }

    // ---------------------------------------------------------------- ①' 表（広い画面。Excel のように入れる）
    //
    // 1行＝受注車両1台、列＝本番ビュー「未納車_岩槻店」の列の順（js/config.js の fields）。行頭に進み具合と保存の状態。
    // 操作: セルを押す / Enter / F2 で編集、Tab・Shift+Tab で左右、Enter・矢印で上下、Esc で取り消し、
    //       チェックは Space（選んでいるチェックのセルをもう一度押しても切り替わる）、Delete で空にする。
    // 保存は自動: 行を抜けたとき、または確定から AUTOSAVE_MS 後に、その行の変えたセルだけを送る。
    //   送る前に読み直し、この画面で扱う項目の値を行の基準と比べる（Modified_Time は比べない。保存で動く CRM の
    //   ワークフローや画面に無い項目の更新でも進むため）。今回送る項目そのものが他で変わっていれば、送らずに
    //   セルを赤くして理由を出す。ほかの項目だけが変わっていれば、基準を最新に差し替えて（画面にも出して）送る。
    //   送った後は必ず読み戻した値で基準を差し替える（読み戻せなければ送った値で）。
    //   1行に送信は同時に1本だけ（送っている間の入力は、終わってからもう一度送る）。
    //   セルを編集している間（選択肢のドロップダウンを開いている間も）は送らない。
    var AUTOSAVE_MS = 3000;
    var WIDE_PX = 700;

    function isWide() { return window.innerWidth >= WIDE_PX; }
    function metaOf(id) {
        if (!state.meta[id]) state.meta[id] = { edits: {}, status: "", msg: "", timer: null, saving: false, again: false, needReload: false, flash: {}, sending: {} };
        return state.meta[id];
    }
    function editable(f, row) {
        if (!f || !exists(f.api)) return false;
        if (f.kind === "bool" || f.kind === "date" || f.kind === "pick") return true;
        if (f.kind === "text") return !/[\r\n]/.test(norm(row[f.api]));
        return false;
    }
    function cellVal(row, f) {
        var m = state.meta[row.id];
        if (m && Object.prototype.hasOwnProperty.call(m.edits, f.api)) return m.edits[f.api];
        return baseValue(f, row);
    }
    // 入力中の値を含めた行（進み具合の計算用）
    function mergedRow(row) {
        var m = state.meta[row.id];
        if (!m || !Object.keys(m.edits).length) return row;
        var o = {};
        Object.keys(row).forEach(function (k) { o[k] = row[k]; });
        Object.keys(m.edits).forEach(function (k) { o[k] = m.edits[k]; });
        return o;
    }
    function fmtSlash(d) { return d && d.length >= 10 ? d.slice(0, 4) + "/" + d.slice(5, 7) + "/" + d.slice(8, 10) : ""; }
    // 日付の入力: 2026/11/2・2026-11-02・20261102・11/2（今年）を受ける。空は ""、読めなければ null
    function parseDateInput(s) {
        s = String(s || "").replace(/[０-９]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xFEE0); })
            .replace(/[／．－]/g, "/").trim();
        if (!s) return "";
        var y, m, d, mt;
        if ((mt = /^(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})$/.exec(s))) { y = +mt[1]; m = +mt[2]; d = +mt[3]; }
        else if ((mt = /^(\d{1,2})[\/\-.](\d{1,2})$/.exec(s))) { y = new Date().getFullYear(); m = +mt[1]; d = +mt[2]; }
        else if ((mt = /^(\d{4})(\d{2})(\d{2})$/.exec(s))) { y = +mt[1]; m = +mt[2]; d = +mt[3]; }
        else return null;
        var dt = new Date(y, m - 1, d);
        if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null;
        return y + "-" + pad2(m) + "-" + pad2(d);
    }
    // 参照（商談データ）の表示: getRecord で読んだ行は { name, id }、一覧の COQL で読んだ行は id だけなので
    // 参照の先（field16.Deal_Name）を見る。紐づけが無ければ空、名前を読めていなければ「—」
    function lookupId(row, api) {
        var lk = row[api];
        if (!lk) return "";
        if (typeof lk === "object") return lk.id ? String(lk.id) : "";
        return String(lk);
    }
    function lookupText(row, api) {
        if (!lookupId(row, api)) return "";
        var lk = row[api];
        if (lk && typeof lk === "object" && lk.name) return String(lk.name);
        var k = lookupNameKey(api);
        if (k && Object.prototype.hasOwnProperty.call(row, k)) return norm(row[k]);
        return "—";
    }

    function gridCols() {
        // 行頭: 納車ステージのチップと進み具合（v=20261214a。納車ステージの項目が無ければ進み具合だけ）
        var cols = [{ head: true, label: stageApi() ? "ステージ／進み具合" : "進み具合" }];
        CFG.fields.forEach(function (f) {
            if (!exists(f.api)) return;
            // 店舗（管理者だけ）・仕入No（表に出さない）は条件つき
            if (f.gridWhen === "never") return;
            if (f.gridWhen === "admin" && !state.isAdmin) return;
            cols.push({ f: f, label: f.label });
            // タスク（表示だけ）は受注車両のすぐ右（固定列の隣）に置く
            if (f.api === CFG.vehicleField && taskCfg()) cols.push({ tasks: true, label: "タスク" });
        });
        // 見出しの「固定」で固定した列（v=20261201d）: 既定の固定列（行頭・顧客名・受注車両）のうち最後のもののすぐ後ろへ、固定した順に寄せる
        var pins = state.pins || [];
        if (!pins.length) return cols;
        var picked = [], rest = [];
        pins.forEach(function (k) {
            cols.forEach(function (c) { if (!c.pinned && !fixedSticky(c) && colKey(c) === k) { c.pinned = true; picked.push(c); } });
        });
        cols.forEach(function (c) { if (!c.pinned) rest.push(c); });
        var at = 0;
        rest.forEach(function (c, i) { if (fixedSticky(c)) at = i + 1; });
        return rest.slice(0, at).concat(picked, rest.slice(at));
    }
    // 既定の固定列（外せない）
    function fixedSticky(col) { return !!(col.head || (col.f && (col.f.api === CFG.customerField || col.f.api === CFG.vehicleField))); }
    function isSticky(col) { return fixedSticky(col) || !!col.pinned; }
    // 列を名前で指す（並び替え・固定の保存、描き直した後の選び直しに使う）
    function colKey(c) {
        if (!c) return "";
        if (c.head) return "__head";
        if (c.tasks) return "__tasks";
        if (c.extra) return "x:" + c.extra;
        return c.f ? c.f.api : "";
    }

    // ---- 見出しの並び替え・列の固定（v=20261201d）。この端末・アカウントごとに覚える（localStorage。使えなくても動く）
    // 並びはページごと（sort = 未納車一覧、sortDone = 納車済み一覧。v=20261214a）、固定は共通
    function loadGridPrefs() {
        state.sort = null;
        state.sorts = { open: null, done: null };
        state.pins = [];
        var p = null;
        try { p = JSON.parse(lsGet(storageKey("gridPrefs")) || "null"); } catch (e) { p = null; }
        if (!p || typeof p !== "object") return;
        // 今の表に在る列（対応表に在り、CRM に在る）だけを受ける（ここでは state.pins が空なので元の並びの列）
        var known = {};
        try { gridCols().forEach(function (c) { known[colKey(c)] = fixedSticky(c) ? "fixed" : "free"; }); } catch (e) { return; }
        function okSort(s) { return !!(s && typeof s.key === "string" && known[s.key] && (s.dir === 1 || s.dir === -1)); }
        try {
            if (okSort(p.sort)) state.sorts.open = { key: p.sort.key, dir: p.sort.dir };
            if (okSort(p.sortDone)) state.sorts.done = { key: p.sortDone.key, dir: p.sortDone.dir };
            if (Array.isArray(p.pins)) {
                p.pins.forEach(function (k) {
                    if (typeof k === "string" && known[k] === "free" && state.pins.indexOf(k) === -1) state.pins.push(k);
                });
            }
        } catch (e) { state.sorts = { open: null, done: null }; state.pins = []; }
        state.sort = (state.page === "open" || state.page === "done") ? state.sorts[state.page] : null;
    }
    function saveGridPrefs() {
        try {
            lsSet(storageKey("gridPrefs"), JSON.stringify({ sort: state.sorts.open || null, sortDone: state.sorts.done || null, pins: state.pins || [] }));
        } catch (e) { /* 使えなくても動く */ }
    }
    // 並べている列（表に無くなった列なら並べない）
    function sortCol() {
        if (!state.sort) return null;
        var cols = gridCols();
        for (var i = 0; i < cols.length; i++) if (colKey(cols[i]) === state.sort.key) return cols[i];
        return null;
    }
    // 並べるための値。空は null（昇順・降順とも最後）。{ n: 数, s: 文字, raw: 文字を文字コードで比べる }
    function sortValue(c, r) {
        var v;
        if (c.head) {
            var p = progressOf(mergedRow(r)), ratio = p.m ? p.n / p.m : null;
            if (!stageApi()) return ratio === null ? null : { n: ratio, s: "" };
            // 納車ステージの選択肢の順 → 空は最後（昇順・降順とも。e）、同じなら進み具合の割合（t。分母 0 は後ろ）
            var sv = stageValueOf(r), opts = stageOptions();
            if (!sv) return ratio === null ? null : { e: true, n: 0, s: "", t: ratio };
            var si = opts.map(stripSp).indexOf(stripSp(sv));
            return si === -1 ? { n: opts.length, s: sv, t: ratio === null ? -1 : ratio } : { n: si, s: "", t: ratio === null ? -1 : ratio };
        }
        if (c.tasks) {
            // 未完了の件数 → いちばん近い期限（期限なしは後ろ）。0 件・読めていないものは空
            var t = taskSumOf(r.id);
            if (!t || !t.n) return null;
            return { n: t.n, s: t.due || "9999-99-99", raw: true };
        }
        if (c.extra) { v = norm(r[c.extra]).trim(); return v ? { n: 0, s: v } : null; }
        var f = c.f;
        if (!f) return null;
        if (f.kind === "lookup") { v = lookupText(r, f.api); return (v && v !== "—") ? { n: 0, s: v } : null; }
        if (f.kind === "number") { v = parseFloat(norm(r[f.api])); return isNaN(v) ? null : { n: v, s: "" }; }
        if (f.kind === "display") {
            v = f.date ? dateOnly(r[f.api]) : String(norm(r[f.api])).trim();
            return v ? { n: 0, s: v, raw: !!f.date } : null;
        }
        v = cellVal(r, f);   // 入力中で未保存の値も含める
        if (f.kind === "bool") return { n: v ? 0 : 1, s: "" };   // 済（✔）→ 未 が昇順
        if (f.kind === "date") return v ? { n: 0, s: String(v), raw: true } : null;
        v = String(v === null || v === undefined ? "" : v).trim();
        if (!v) return null;
        if (f.kind === "pick" && f.options && f.options.length) {
            // 選択肢の順。比べるときは空白を除く（field44 の表示名と内部値の違い）。選択肢に無い値は後ろで五十音
            var strip = function (x) { return String(x).replace(/[\s　]/g, ""); };
            var idx = f.options.map(strip).indexOf(strip(v));
            return idx === -1 ? { n: f.options.length, s: v } : { n: idx, s: "" };
        }
        return { n: 0, s: v };
    }
    function cmpSort(a, b, dir) {
        if (!a && !b) return 0;
        if (!a) return 1;
        if (!b) return -1;
        // e: 空のまとまり（行頭の納車ステージが空）。昇順・降順とも最後（その中は t で並べる）
        if (!!a.e !== !!b.e) return a.e ? 1 : -1;
        var d = 0;
        if (a.n !== b.n) d = a.n < b.n ? -1 : 1;
        else if (a.s !== b.s) d = (a.raw || b.raw) ? (a.s < b.s ? -1 : 1) : byJa(a.s, b.s);
        else if (a.t !== undefined && b.t !== undefined && a.t !== b.t) d = a.t < b.t ? -1 : 1;
        return d * dir;
    }
    // 見出しの文字を押した: 昇順 → 降順 → 元の並び
    function cycleSort(ci) {
        var c = state.gridCols[ci];
        if (!c) return;
        var key = colKey(c);
        if (!state.sort || state.sort.key !== key) state.sort = { key: key, dir: 1 };
        else if (state.sort.dir === 1) state.sort = { key: key, dir: -1 };
        else state.sort = null;
        if (state.page === "open" || state.page === "done") state.sorts[state.page] = state.sort;
        saveGridPrefs();
        redrawGrid();
    }
    // 見出しの「固定」を押した: 固定する（左の固定列のすぐ後ろへ）／外す（元の位置へ）
    function togglePin(ci) {
        var c = state.gridCols[ci];
        if (!c || fixedSticky(c)) return;
        var key = colKey(c), i = (state.pins || []).indexOf(key);
        if (!state.pins) state.pins = [];
        if (i !== -1) state.pins.splice(i, 1);
        else {
            // 固定列が表の幅の半分を超えるなら、それ以上は固定しない
            var wrap = $("grid-wrap");
            if (wrap) {
                var w = 0;
                state.gridCols.forEach(function (cc, k) {
                    if (!isSticky(cc)) return;
                    var t = wrap.querySelector("th[data-c='" + k + "']");
                    if (t) w += t.getBoundingClientRect().width;
                });
                var th = wrap.querySelector("th[data-c='" + ci + "']");
                var add = th ? th.getBoundingClientRect().width : 0;
                if (w + add > wrap.clientWidth / 2) {
                    setGridMessage("固定した列が表の幅の半分を超えるため、「" + c.label + "」は固定できません（ほかの列の固定を外してください）。");
                    return;
                }
            }
            state.pins.push(key);
        }
        saveGridPrefs();
        redrawGrid();
    }
    // 表を描き直す（選んでいたセルは同じ行・同じ列で選び直す。行ごとの入力・保存の状態は state.meta に id で残っている）
    function redrawGrid() {
        var pos = captureListPos();
        renderList();
        restoreListPos(pos);
    }

    function renderGrid(rows) {
        state.gridView = rows;
        state.gridCols = gridCols();
        var cols = state.gridCols;
        var h = "<div class='grid-wrap' id='grid-wrap' tabindex='0' role='grid' aria-label='" + (state.page === "done" ? "納車済みの表" : "未納車の表") + "'><table class='grid'><thead><tr>";
        cols.forEach(function (c, ci) {
            // 見出しを押すと並び替え（▲ 昇順 / ▼ 降順）。既定の固定列のほかは「固定」ボタン
            var sorted = state.sort && state.sort.key === colKey(c);
            var arrow = sorted ? (state.sort.dir === 1 ? "▲" : "▼") : "";
            var pin = fixedSticky(c) ? "" : "<button type='button' class='th-pin" + (c.pinned ? " on" : "") + "' data-pin='" + ci + "' tabindex='-1' aria-pressed='" + (c.pinned ? "true" : "false") +
                "' title='" + (c.pinned ? "固定を外す" : "この列を左に固定") + "'>" + (c.pinned ? "固定中" : "固定") + "</button>";
            h += "<th class='" + (isSticky(c) ? "sticky" : "") + ((c.f && !editable(c.f, {}) && c.f.kind !== "text") || c.tasks ? " th-ro" : "") + (sorted ? " th-sorted" : "") +
                "' data-c='" + ci + "' title='押すと並び替え（昇順 → 降順 → 元の並び）'" + (sorted ? " aria-sort='" + (state.sort.dir === 1 ? "ascending" : "descending") + "'" : "") + ">" +
                "<span class='th-label'>" + esc(c.label) + "</span>" + (arrow ? "<span class='th-arrow'>" + arrow + "</span>" : "") + pin + "</th>";
        });
        h += "</tr></thead><tbody>";
        rows.forEach(function (row, ri) {
            h += "<tr data-r='" + ri + "'>";
            cols.forEach(function (c, ci) { h += "<td data-r='" + ri + "' data-c='" + ci + "'></td>"; });
            h += "</tr>";
        });
        h += "</tbody></table></div>";
        $("list").innerHTML = h;
        rows.forEach(function (row, ri) { updateRow(ri); });
        placeSticky();
        updateGridStatus();
    }

    // 左の固定列（行頭・顧客名・受注車両）の left を、実際の幅から決める
    function placeSticky() {
        var table = document.querySelector("#grid-wrap table");
        if (!table) return;
        var left = 0, cols = state.gridCols;
        var heads = table.querySelectorAll("thead th");
        cols.forEach(function (c, ci) {
            if (!isSticky(c)) return;
            var w = heads[ci].getBoundingClientRect().width;
            table.querySelectorAll("[data-c='" + ci + "']").forEach(function (el) { el.style.left = left + "px"; });
            left += w;
        });
    }

    function cellEl(ri, ci) { return document.querySelector("#grid-wrap td[data-r='" + ri + "'][data-c='" + ci + "']"); }

    // 1行を描き直す（編集中のセルは触らない）
    function updateRow(ri) {
        var row = state.gridView[ri];
        if (!row) return;
        var m = state.meta[row.id];
        state.gridCols.forEach(function (c, ci) {
            if (state.editing && state.editing.r === ri && state.editing.c === ci) return;
            var td = cellEl(ri, ci);
            if (td) paintCell(td, row, c, m);
        });
        schedulePlaceSticky();
    }
    // 固定列（顧客名・受注車両）は入力で幅が変わるので、描き直したら次の描画の前に位置を合わせ直す（何行描いても1回）
    var stickyQueued = false;
    function schedulePlaceSticky() {
        if (stickyQueued) return;
        stickyQueued = true;
        requestAnimationFrame(function () { stickyQueued = false; placeSticky(); });
    }

    function paintCell(td, row, c, m) {
        var cls = [], text = "", title = "";
        if (isSticky(c)) cls.push("sticky");
        if (c.head) {
            var p = progressOf(mergedRow(row));
            cls.push("c-head");
            var st = "";
            if (m && m.saving) st = "<span class='st st-saving'>保存中…</span>";
            else if (m && hasConflicts(m)) { st = conflictHtml(row, m); cls.push("row-err"); cls.push("c-head-rs"); }
            else if (m && (m.status === "error" || m.status === "conflict")) { st = "<span class='st st-err'>" + esc(m.msg) + "</span>"; cls.push("row-err"); }
            else if (m && m.status === "warn") st = "<span class='st st-warn'>" + esc(m.msg) + "</span>";
            else if (m && Object.keys(m.edits).length) st = "<span class='st st-dirty'>未保存</span>";
            else if (m && m.status === "saved") st = "<span class='st st-ok'>保存済み</span>";
            if (m && m.needReload) st += " <button type='button' class='row-reload' data-reload='" + esc(row.id) + "'>読み直す</button>";
            // 1台の画面（タスクの一覧・追加もここ）を開くボタン
            var openBtn = "<button type='button' class='row-open' data-open='" + esc(row.id) + "' title='この車の画面（タスク）を開く'>開く</button>";
            // 納車ステージのチップ（入力中の値も含む。表で選び直したらすぐ変わる）。空なら進み具合 n/m を灰色で。
            // ステージがあるときも n/m を小さく添える（v=20261214a）
            var chip = stageChip(stageValueOf(row)), pnTitle = "済んだ項目 " + p.n + "/" + p.m;
            var prog = !stageApi() ? "<b class='pn'>" + p.n + "/" + p.m + "</b>"
                : chip ? chip + "<span class='pn pn-sub' title='" + esc(pnTitle) + "'>" + p.n + "/" + p.m + "</span>"
                : "<span class='pn pn-empty' title='納車ステージ未選択・" + esc(pnTitle) + "'>" + p.n + "/" + p.m + "</span>";
            td.innerHTML = openBtn + prog + st;
        } else if (c.tasks) {
            cls.push("ro");
            cls.push("c-task");
            if (taskOverdue(row.id)) cls.push("c-task-over");
            td.textContent = taskSumText(row.id);
            title = taskOverdue(row.id) ? "期限を過ぎた未完了のタスクがあります" : "未完了のタスクの件数／いちばん近い期限（開くで一覧）";
        } else if (c.extra) {
            cls.push("ro");
            td.textContent = norm(row[c.extra]);
        } else {
            var f = c.f;
            if (f.kind === "lookup") { cls.push("ro"); text = lookupText(row, f.api); }
            else if (f.kind === "display") { cls.push("ro"); text = f.date ? fmtSlash(dateOnly(row[f.api])) : norm(row[f.api]); }
            else if (f.kind === "number") {
                cls.push("ro"); text = norm(row[f.api]);
                if (text !== "" && !isNaN(Number(text))) text = String(Math.round(Number(text)));
                cls.push("num");
            } else {
                var v = cellVal(row, f);
                if (!editable(f, row)) { cls.push("ro"); title = "改行を含むため、ここでは直せません（CRM の画面で直してください）"; text = String(v).replace(/[\r\n]+/g, " ⏎ "); }
                else if (f.kind === "date") text = fmtSlash(v);
                else if (f.kind === "bool") { text = v ? "✔" : ""; cls.push("c-bool"); }
                else text = v;
                if (m) {
                    var has = Object.prototype.hasOwnProperty.call(m.edits, f.api);
                    var sending = m.saving && Object.prototype.hasOwnProperty.call(m.sending, f.api);
                    if (sending) cls.push("c-saving");
                    else if (has && m.conflicts && m.conflicts[f.api]) cls.push("c-err");
                    else if (has && m.status === "error") cls.push("c-err");
                    else if (has) cls.push("c-dirty");
                    else if (m.flash[f.api]) cls.push("c-saved");
                }
            }
            td.textContent = text;
        }
        if (changedByRefresh(row, c)) cls.push("c-changed");
        if (state.active && state.gridView[state.active.r] === row && state.gridCols[state.active.c] === c) cls.push("active");
        td.className = cls.join(" ");
        if (title) td.title = title; else td.removeAttribute("title");
    }

    function updateGridStatus() {
        var el = $("grid-status");
        if (!state.gridMode) { el.hidden = true; return; }
        var dirty = 0, saving = 0, err = 0;
        Object.keys(state.meta || {}).forEach(function (id) {
            var m = state.meta[id];
            if (m.saving) saving++;
            if (m.status === "error" || hasConflicts(m)) err++;
            else if (Object.keys(m.edits).length && !m.saving) dirty++;
        });
        var parts = [];
        if (saving) parts.push("保存中 " + saving + " 行");
        if (dirty) parts.push("未保存 " + dirty + " 行（行を抜けるか数秒で保存します）");
        if (err) parts.push("保存できなかった行 " + err + " 行（行頭に理由）");
        el.className = "grid-status" + (err ? " gs-err" : (dirty || saving ? " gs-dirty" : ""));
        el.textContent = parts.length ? parts.join("　") : "入力はすべて保存済みです。セルを押すか Enter で入力、Tab・矢印で移動、Esc で取り消し。";
        el.hidden = false;
    }
    function hasUnsaved() {
        return Object.keys(state.meta || {}).some(function (id) { var m = state.meta[id]; return m.saving || Object.keys(m.edits).length > 0; });
    }

    // ---- 選択と移動
    function setActive(ri, ci, noScroll) {
        var nRows = state.gridView.length, nCols = state.gridCols.length;
        if (!nRows) return;
        ri = Math.max(0, Math.min(nRows - 1, ri));
        ci = Math.max(0, Math.min(nCols - 1, ci));
        var prev = state.active;
        state.active = { r: ri, c: ci };
        if (prev) { var pt = cellEl(prev.r, prev.c); if (pt) pt.classList.remove("active"); }
        var td = cellEl(ri, ci);
        if (td) {
            td.classList.add("active");
            if (!noScroll) scrollCellIntoView(td);
        }
        // 行を抜けたら、その行を保存する
        if (prev && prev.r !== ri) { var pr = state.gridView[prev.r]; if (pr) requestSave(pr, 0); }
    }
    function scrollCellIntoView(td) {
        var wrap = $("grid-wrap");
        if (!wrap) return;
        var stickyW = 0;
        state.gridCols.forEach(function (c, ci) { if (isSticky(c)) { var th = wrap.querySelector("th[data-c='" + ci + "']"); if (th) stickyW += th.getBoundingClientRect().width; } });
        // まずブラウザに近い位置まで送らせる（表の枠・ページのどちらが送られるものでも効く）
        if (!td.classList.contains("sticky") && td.scrollIntoView) {
            try { td.scrollIntoView({ block: "nearest", inline: "nearest" }); } catch (e) { td.scrollIntoView(false); }
        }
        // そのうえで、固定列（左）と見出し行（上）の下に隠れないように、表の枠の見えている範囲で合わせる。
        // 見えている範囲は縦・横のスクロールバーを除いた clientWidth / clientHeight で測る
        var wr = wrap.getBoundingClientRect(), r = td.getBoundingClientRect();
        var headH = wrap.querySelector("thead").getBoundingClientRect().height;
        var viewL = wr.left + wrap.clientLeft, viewR = viewL + wrap.clientWidth;
        var viewT = wr.top + wrap.clientTop, viewB = viewT + wrap.clientHeight;
        if (!td.classList.contains("sticky")) {
            if (r.left < viewL + stickyW) wrap.scrollLeft -= (viewL + stickyW - r.left);
            else if (r.right > viewR) wrap.scrollLeft += (r.right - viewR);
        }
        if (r.top < viewT + headH) wrap.scrollTop -= (viewT + headH - r.top);
        else if (r.bottom > viewB) wrap.scrollTop += (r.bottom - viewB);
    }
    function move(dr, dc) {
        if (!state.active) { setActive(0, 1); return; }
        setActive(state.active.r + dr, state.active.c + dc);
    }
    function activeCol() { return state.active ? state.gridCols[state.active.c] : null; }
    function activeRow() { return state.active ? state.gridView[state.active.r] : null; }

    // ---- 値を入れる
    // noSchedule: 選択肢のドロップダウンで選んでいる最中（編集を終えたときに予約する）
    function applyValue(row, f, v, noSchedule) {
        var m = metaOf(row.id), base = baseValue(f, row);
        if (v === base) delete m.edits[f.api]; else m.edits[f.api] = v;
        if (m.status !== "conflict" && !m.needReload) { m.status = ""; m.msg = ""; }
        delete m.flash[f.api];
        var ri = state.gridView.indexOf(row);
        if (ri !== -1) updateRow(ri);
        updateGridStatus();
        if (!noSchedule) requestSave(row, AUTOSAVE_MS);
    }

    function startEdit(initial) {
        var c = activeCol(), row = activeRow();
        if (!c || !row || !c.f || !editable(c.f, row) || c.f.kind === "bool") return;
        var m = state.meta[row.id];
        if (m && m.saving && Object.prototype.hasOwnProperty.call(m.sending, c.f.api)) {
            setGridMessage("このセルは保存中です。少し待ってから入れてください。");
            return;
        }
        var f = c.f, td = cellEl(state.active.r, state.active.c), cur = cellVal(row, f), el;
        if (f.kind === "pick") {
            el = document.createElement("select");
            var opts = f.options.slice();
            if (cur && opts.indexOf(cur) === -1) opts.push(cur);
            var o0 = document.createElement("option"); o0.value = ""; o0.textContent = "（空）"; el.appendChild(o0);
            opts.forEach(function (o) { var op = document.createElement("option"); op.value = o; op.textContent = o; el.appendChild(op); });
            el.value = cur;
        } else {
            el = document.createElement("input");
            el.type = "text";
            if (f.kind === "date") { el.placeholder = "2026/11/2 か 11/2"; el.value = initial !== undefined ? initial : fmtSlash(cur); }
            else { el.maxLength = f.maxLength || 255; el.value = initial !== undefined ? initial : cur; }
        }
        el.className = "cell-editor";
        state.editing = { r: state.active.r, c: state.active.c, el: el, row: row, f: f, orig: cur };
        td.textContent = "";
        td.classList.add("editing");
        td.appendChild(el);
        schedulePlaceSticky();
        el.addEventListener("keydown", onEditorKey);
        el.addEventListener("blur", function () { if (state.editing && state.editing.el === el) finishEdit(true, true); });
        // 選んだ値はすぐ画面（進み具合・色）に出すが、送るのは編集を終えてから（行を抜けたとき・確定から3秒後）
        if (f.kind === "pick") el.addEventListener("change", function () { if (state.editing && state.editing.el === el) applyValue(row, f, el.value, true); });
        el.focus();
        if (el.select && f.kind !== "pick" && initial === undefined) el.select();
        if (f.kind === "pick" && initial === "open" && el.showPicker) { try { el.showPicker(); } catch (e) { /* 開けなくてもキーで選べる */ } }
    }

    // 編集を終える。commit=false は取り消し。blur=true はセルの外を押したとき（日付が読めなければ取り消す）
    function finishEdit(commit, blur) {
        var ed = state.editing;
        if (!ed) return true;
        var f = ed.f, v;
        if (commit) {
            if (f.kind === "date") {
                v = parseDateInput(ed.el.value);
                if (v === null) {
                    if (!blur) { ed.el.classList.add("bad"); setGridMessage("日付は 2026/11/2 か 11/2 の形で入れてください（Esc で取り消し）。"); return false; }
                    setGridMessage("日付の形が読めなかったので、取り消しました。");
                    commit = false;
                }
            } else if (f.kind === "pick") v = ed.el.value;
            else {
                v = ed.el.value.trim();
                if (f.required && v === "") {
                    if (!blur) { ed.el.classList.add("bad"); setGridMessage(f.label + "は空にできません（Esc で取り消し）。"); return false; }
                    setGridMessage(f.label + "は空にできないので、取り消しました。");
                    commit = false;
                }
            }
        }
        state.editing = null;
        var td = cellEl(ed.r, ed.c);
        if (td) td.classList.remove("editing");
        if (commit) {
            if (v !== cellVal(ed.row, f)) applyValue(ed.row, f, v);
            else {
                if (state.gridView[ed.r] === ed.row) updateRow(ed.r);
                // 選択肢はドロップダウンの中で選んだときに値だけ入れてあるので、確定したここで保存を予約する
                requestSave(ed.row, AUTOSAVE_MS);
            }
        } else {
            if (f.kind === "pick" && cellVal(ed.row, f) !== ed.orig) applyValue(ed.row, f, ed.orig);
            else if (state.gridView[ed.r] === ed.row) updateRow(ed.r);
        }
        if (!blur) { var w = $("grid-wrap"); if (w) w.focus({ preventScroll: true }); }
        return true;
    }
    function commitEditing() { if (state.editing) finishEdit(true, true); }

    function onEditorKey(e) {
        var ed = state.editing;
        if (!ed) return;
        // 日本語の変換中（IME）の Enter・矢印は変換のためのキー。セルの確定・移動にしない
        if (e.isComposing || e.keyCode === 229) { e.stopPropagation(); return; }
        var k = e.key;
        if (k === "Escape") { e.preventDefault(); finishEdit(false, false); return; }
        if (k === "Enter") { e.preventDefault(); if (finishEdit(true, false)) move(e.shiftKey ? -1 : 1, 0); return; }
        if (k === "Tab") { e.preventDefault(); if (finishEdit(true, false)) move(0, e.shiftKey ? -1 : 1); return; }
        if (ed.f.kind !== "pick" && (k === "ArrowUp" || k === "ArrowDown")) {
            e.preventDefault(); if (finishEdit(true, false)) move(k === "ArrowUp" ? -1 : 1, 0); return;
        }
        e.stopPropagation();
    }

    function onGridKey(e) {
        if (state.editing || !state.gridMode) return;
        if (e.target && e.target.id !== "grid-wrap") return;
        var k = e.key, c = activeCol(), row = activeRow();
        if (!state.active && /^Arrow|^Tab$|^Enter$/.test(k)) { e.preventDefault(); setActive(0, 1); return; }
        if (k === "ArrowUp") { e.preventDefault(); move(-1, 0); }
        else if (k === "ArrowDown") { e.preventDefault(); move(1, 0); }
        else if (k === "ArrowLeft") { e.preventDefault(); move(0, -1); }
        else if (k === "ArrowRight") { e.preventDefault(); move(0, 1); }
        else if (k === "Tab") { e.preventDefault(); move(0, e.shiftKey ? -1 : 1); }
        else if (k === "Enter" || k === "F2") {
            e.preventDefault();
            if (c && c.f && editable(c.f, row) && c.f.kind !== "bool") startEdit();
            else if (k === "Enter") move(e.shiftKey ? -1 : 1, 0);
        } else if (k === " " || k === "Spacebar") {
            if (c && c.f && c.f.kind === "bool" && editable(c.f, row)) { e.preventDefault(); toggleBool(); }
        } else if (k === "Delete" || k === "Backspace") {
            if (c && c.f && editable(c.f, row) && c.f.kind !== "bool") { e.preventDefault(); applyValue(row, c.f, ""); }
        } else if (k === "Process" || e.keyCode === 229) {
            // 日本語入力（IME）を始めたとき: 空の入力欄で編集を始め、変換はそこで続ける
            if (c && c.f && editable(c.f, row) && (c.f.kind === "text" || c.f.kind === "date")) startEdit("");
        } else if (k.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
            if (c && c.f && editable(c.f, row) && c.f.kind !== "bool") {
                e.preventDefault();
                if (c.f.kind === "pick") startEdit(); else startEdit(k);
            }
        }
    }
    function toggleBool() {
        var c = activeCol(), row = activeRow();
        if (!c || !c.f || c.f.kind !== "bool" || !editable(c.f, row)) return;
        var m = state.meta[row.id];
        if (m && m.saving && Object.prototype.hasOwnProperty.call(m.sending, c.f.api)) { setGridMessage("このセルは保存中です。"); return; }
        applyValue(row, c.f, !cellVal(row, c.f));
    }
    function setGridMessage(t) {
        var el = $("grid-status");
        el.textContent = t;
        el.className = "grid-status gs-err";
        el.hidden = false;
        clearTimeout(state.gridMsgTimer);
        state.gridMsgTimer = setTimeout(updateGridStatus, 4000);
    }

    function onGridMouseDown(e) {
        if (!state.gridMode) return;
        var t = e.target;
        if (t.classList && t.classList.contains("row-reload")) { e.preventDefault(); reloadRow(t.getAttribute("data-reload")); return; }
        if (t.classList && t.classList.contains("row-open")) {
            e.preventDefault();
            var oid = t.getAttribute("data-open");
            // 未保存の入力があれば先に画面の中で知らせる（保存してからもう一度「開く」）
            guardLeave(function () { openCar(oid); }, "この車の画面を開く");
            return;
        }
        if (t.classList && t.classList.contains("rs-btn")) { e.preventDefault(); resolveRow(t.getAttribute("data-id"), t.getAttribute("data-api"), t.getAttribute("data-rs")); return; }
        if (t.classList && t.classList.contains("cell-editor")) return; // 編集中の入力欄の中
        // 見出し: 「固定」ボタンは列の固定、ほかは並び替え（左ボタンだけ）。編集中のセルは先に確定する
        // （日付が読めないなど確定できなければ、並び替え・固定はしない）
        var th = t.closest ? t.closest("#grid-wrap th") : null;
        if (th) {
            e.preventDefault();
            if (e.button !== undefined && e.button !== 0) return;
            if (state.editing && !finishEdit(true, false)) return;
            var hc = Number(th.getAttribute("data-c"));
            if (t.closest(".th-pin")) togglePin(hc); else cycleSort(hc);
            return;
        }
        var td = t.closest ? t.closest("#grid-wrap td") : null;
        if (!td) return;
        e.preventDefault(); // フォーカスは表に置く（入力欄の blur で確定する）
        if (state.editing) finishEdit(true, true);
        var ri = Number(td.getAttribute("data-r")), ci = Number(td.getAttribute("data-c"));
        var wasActive = state.active && state.active.r === ri && state.active.c === ci;
        setActive(ri, ci, true);
        $("grid-wrap").focus({ preventScroll: true });
        var c = activeCol(), row = activeRow();
        if (!c || !c.f || !editable(c.f, row)) return;
        if (c.f.kind === "bool") { if (wasActive) toggleBool(); }
        else startEdit(c.f.kind === "pick" ? "open" : undefined);
    }

    // ---- 自動保存
    function requestSave(row, delay) {
        var m = state.meta[row.id];
        if (!m || !Object.keys(m.edits).length) return;
        clearTimeout(m.timer);
        if (m.needReload) return; // 読み直すまで送らない（理由は行頭）
        if (hasConflicts(m)) return; // 同じ項目で止まった行は、選び終えるまで送らない
        m.timer = setTimeout(function () { saveRow(row); }, delay || 0);
    }
    function flushAll() {
        commitEditing();
        (state.rows || []).forEach(function (row) { var m = state.meta[row.id]; if (m && Object.keys(m.edits).length && !m.saving && !m.needReload && !hasConflicts(m)) saveRow(row); });
    }
    function rowAlive(row) { return row.__gen === state.listSeq && state.rows.indexOf(row) !== -1; }
    function repaint(row) {
        if (!state.gridMode || !rowAlive(row)) return;
        var ri = state.gridView.indexOf(row);
        if (ri !== -1) { updateRow(ri); placeSticky(); }   // 選び直しで行頭の列が広がる・戻ると、右の固定列の位置もずらす
        updateGridStatus();
    }
    function setRowError(row, m, status, msg, needReload) {
        m.status = status; m.msg = msg; if (needReload) m.needReload = true;
        repaint(row);
    }

    // 比べるための値（取り方で形が違いうるものをそろえる）。
    // 選択肢は空白を除く（field44 の表示「頭金入金済 立替未」と内部値「頭金 入金済 立替未」を同じと見る）、
    // 数（数式）は数として、日付は日付の部分だけ、文字は前後の空白を除く
    function cmpValue(f, rec) {
        var v = baseValue(f, rec);
        if (typeof v === "boolean") return v;
        if (f.kind === "pick") return String(v).replace(/[\s　]/g, "");
        if (f.kind === "number") { var n = parseFloat(v); return isNaN(n) ? String(v) : String(Math.round(n * 1000) / 1000); }
        return String(v).trim();
    }
    // この画面で扱う項目（表示だけの列も含む。対応表の全項目）のうち、a と b で値が違うもの
    function changedFields2(a, b) {
        var out = [];
        CFG.fields.forEach(function (f) {
            if (!f.api || !exists(f.api)) return;
            if (cmpValue(f, a) !== cmpValue(f, b)) out.push(f);
        });
        return out;
    }
    // 知らせるのは入力する項目だけ（表示だけの項目・数式は、ワークフローや日付で変わるので黙って最新にする）
    function inputLabels(fs) {
        return fs.filter(function (f) { return f.kind === "date" || f.kind === "pick" || f.kind === "text" || f.kind === "bool"; })
            .map(function (f) { return f.label; });
    }
    // CRM から読んだレコードで行の基準を差し替える（getRecord の参照は名前も持つので、一覧で読んだ参照の先の名前は捨てる）
    function adoptRecord(row, rec) {
        Object.keys(rec).forEach(function (k) { if (k !== "__gen") row[k] = rec[k]; });
        dropLookupNames(row);
    }
    function dropLookupNames(row) {
        CFG.fields.forEach(function (f) { var k = f.kind === "lookup" ? lookupNameKey(f.api) : ""; if (k) delete row[k]; });
    }

    async function saveRow(row) {
        var m = state.meta[row.id];
        if (!m) return;
        clearTimeout(m.timer);
        if (m.saving) { m.again = true; return; }       // 二重に送らない。終わってからもう一度
        var apis = Object.keys(m.edits);
        if (!apis.length || m.needReload || hasConflicts(m)) return;
        // 同じ行のセルを編集している間（選択肢のドロップダウンを開いている間も）は送らない。確定から改めて待つ
        if (state.editing && state.editing.row === row) { requestSave(row, AUTOSAVE_MS); return; }
        var editor = "";
        if (editorReady()) {
            editor = String($("grid-editor").value || "").trim();
            if (!editor) { setRowError(row, m, "error", "表の上の「入れた方」を入れてください（入れると保存します）"); return; }
        }
        var sent = {};
        apis.forEach(function (a) { sent[a] = m.edits[a]; });
        var gen = row.__gen;
        m.saving = true; m.sending = sent; m.status = ""; m.msg = ""; m.again = false;
        repaint(row);
        var data, refreshed = [];
        try {
            var fresh = await getOne(CFG.module, row.id);
            if (row.__gen !== gen) return;
            // 競合は値で見る（Modified_Time はワークフローや画面に無い項目の更新でも進むので見ない）
            var changed = changedFields2(fresh, row);
            var clash = changed.filter(function (f) { return Object.prototype.hasOwnProperty.call(sent, f.api); });
            if (clash.length) {
                // 送らずに、止まった項目ごとに「CRM の今の値 / あなたが入れた値」を選んでもらう。
                // 行の基準は最新にする（止まっていない項目の入力はそのまま保つ。選び終えるまで自動保存しない）
                adoptRecord(row, fresh);
                if (!m.conflicts) m.conflicts = {};
                clash.forEach(function (f) { m.conflicts[f.api] = { crm: baseValue(f, fresh), mine: sent[f.api] }; });
                m.saving = false; m.sending = {};
                m.status = "conflict"; m.msg = "";
                repaint(row);
                return;
            }
            if (changed.length) {
                // 送らない項目だけが変わっていた: 基準を最新に差し替え、画面にも出してから送る
                adoptRecord(row, fresh);
                refreshed = inputLabels(changed);
                repaint(row);
            }
            data = { id: row.id };
            apis.forEach(function (a) { data[a] = toSend(a, sent[a]); });
            if (editorReady()) data[CFG.editorField] = editor;
            if (editedAtReady()) data[CFG.editedAtField] = nowIso();
            var res = await ZOHO.CRM.API.updateRecord({ Entity: CFG.module, APIData: data, Trigger: CFG.trigger });
            var r0 = res && res.data && res.data[0];
            if (!r0 || String(r0.code || "").toUpperCase() !== "SUCCESS") throw (r0 || res || "保存の応答がありませんでした");
        } catch (e) {
            if (row.__gen !== gen) return;
            m.saving = false; m.sending = {};
            setRowError(row, m, "error", "保存できませんでした（" + errText(e) + "）。セルを直すか、もう一度入れると送り直します");
            return;
        }
        // ここから先は CRM に入った後。納車済み一覧で保存した（納車完了を外した等）ときは、
        // ダッシュボードが使い回す未納車の行が古くなるので捨てる（v=20261214a）
        if (state.page !== "open") state.openCache = null;
        var back = null, backErr = null;
        try { back = await getOne(CFG.module, row.id); } catch (e2) { backErr = e2; }
        if (row.__gen !== gen) return;
        // 保存が通ったら、必ず行の基準を差し替える（読み戻した値。読み戻せなければ送った値）
        if (back) adoptRecord(row, back);
        else apis.forEach(function (a) { row[a] = data[a]; });
        // 送った値のままのセルだけ「未保存」から外す（送っている間に入れ直したセルは残す）
        apis.forEach(function (a) { if (m.edits[a] === sent[a]) delete m.edits[a]; });
        m.saving = false; m.sending = {};
        var also = refreshed.length ? "。ほかで変わっていた項目（" + refreshed.join("・") + "）は最新を表示しています" : "";
        if (!back) {
            m.status = "warn";
            m.msg = "保存しました。保存後の内容を読み戻せませんでした（" + errText(backErr) + "）。表は送った値で表示しています" + also;
            repaint(row);
            if (m.again || Object.keys(m.edits).length) requestSave(row, m.again ? 0 : AUTOSAVE_MS);
            return;
        }
        var diffs = [];
        apis.forEach(function (a) { if (!sameValue(a, data[a], back)) diffs.push(labelOf(a)); });
        if (diffs.length) { m.status = "warn"; m.msg = "保存しましたが、入れた値と違う値になりました（" + diffs.join("・") + "）" + also; }
        else if (also) { m.status = "warn"; m.msg = "保存しました" + also; }
        else { m.status = "saved"; m.msg = ""; }
        apis.forEach(function (a) { m.flash[a] = true; });
        repaint(row);
        setTimeout(function () { apis.forEach(function (a) { delete m.flash[a]; }); if (m.status === "saved") m.status = ""; repaint(row); }, 1500);
        followUpDisplay(row);
        if (m.again || Object.keys(m.edits).length) requestSave(row, m.again ? 0 : AUTOSAVE_MS);
    }

    // 保存の後に CRM のワークフローが書く「表示だけ」の項目（日数の数式など）は、
    // 保存直後の読み戻しに間に合わないことがある（sandbox で実測: 読み戻しの後に、当時は表示だけだった納車ステージが変わった）。
    // 少し待ってからその行を読み直し、表示だけの項目が変わっていれば出す（入力する項目には触らない。
    // v=20261201a から納車ステージは手で選ぶ項目なので、ここでは読み直さない）
    var FOLLOW_MS = 6000;
    function followUpDisplay(row) {
        var gen = row.__gen;
        setTimeout(async function () {
            if (row.__gen !== gen || !rowAlive(row)) return;
            var fresh;
            try { fresh = await getOne(CFG.module, row.id); } catch (e) { return; }
            if (!fresh || row.__gen !== gen || !rowAlive(row)) return;
            var until = Date.now() + FLASH_MS, changed = [];
            CFG.fields.forEach(function (f) {
                if (!f.api || (f.kind !== "display" && f.kind !== "number") || !exists(f.api)) return;
                if (norm(row[f.api]) !== norm(fresh[f.api])) { row[f.api] = fresh[f.api]; changed.push(f.api); }
            });
            if (!changed.length) return;
            state.flashChanged = state.flashChanged || {};
            var fl = state.flashChanged[row.id] = state.flashChanged[row.id] || {};
            changed.forEach(function (a) { fl[a] = until; });
            repaint(row);
            setTimeout(function () { if (rowAlive(row)) repaint(row); }, FLASH_MS + 50);
        }, FOLLOW_MS);
    }

    async function reloadRow(id) {
        var row = null;
        state.rows.forEach(function (r) { if (String(r.id) === String(id)) row = r; });
        if (!row) return;
        var m = metaOf(row.id);
        if (m.saving) return;
        if (state.editing && state.editing.row === row) finishEdit(false, true);
        var gen = row.__gen;
        try {
            var fresh = await getOne(CFG.module, row.id);
            if (row.__gen !== gen) return;
            Object.keys(fresh).forEach(function (k) { row[k] = fresh[k]; });
            dropLookupNames(row);
            clearTimeout(m.timer);
            state.meta[row.id] = null; delete state.meta[row.id];
            repaint(row);
        } catch (e) {
            setRowError(row, m, "error", "読み直せませんでした（" + errText(e) + "）", true);
        }
    }

    // 一覧を読み直す前・表を離れる前に、未保存があれば画面の中で知らせる
    function guardLeave(action, label) {
        commitEditing();
        if (!hasUnsaved()) { action(); return; }
        state.pendingLeave = action;
        setNotice("list-notice", "warn", "まだ CRM に入っていない入力があります（" + esc(label) + "）。" +
            "<br><button type='button' class='btn-sub' id='leave-save'>先に保存する</button> " +
            "<button type='button' class='btn-sub' id='leave-discard'>保存せずに進む（入れた内容は消えます）</button> " +
            "<button type='button' class='btn-sub' id='leave-cancel'>やめる</button>");
    }

    // ---- 同じ項目で止まったときの選び直し（表）
    // 止まった項目ごとに「CRM の今の値（ほかの方が変更）/ あなたが入れた値」を並べ、
    // 「CRM の値にする」「自分の値で上書きする」を選ぶ。止まっていない項目の入力はそのまま。
    // すべて選び終えたら送り直す（そのときの最新と改めて比べ、さらに変わっていればもう一度選んでもらう）。
    function hasConflicts(m) { return !!(m && m.conflicts && Object.keys(m.conflicts).length); }
    function fieldOf(api) {
        for (var i = 0; i < CFG.fields.length; i++) if (CFG.fields[i].api === api) return CFG.fields[i];
        return { api: api, label: api, kind: "text" };
    }
    function fmtVal(f, v) {
        if (f.kind === "bool") return v ? "✔（入）" : "（空）";
        if (v === null || v === undefined || v === "") return "（空）";
        if (f.kind === "date") return fmtSlash(String(v));
        if (f.kind === "lookup") return lookupLabel(f.api, String(v));   // 参照は id ではなく商談名で出す
        return String(v);
    }
    function conflictHtml(row, m) {
        var h = "<span class='st st-err'>ほかの方が同じ項目を変更しました。項目ごとに選んでください（選び終えるまで保存しません）</span>";
        Object.keys(m.conflicts).forEach(function (api) {
            var f = fieldOf(api), c = m.conflicts[api];
            var mine = Object.prototype.hasOwnProperty.call(m.edits, api) ? m.edits[api] : c.mine;
            h += "<div class='rs'><b>" + esc(f.label) + "</b>" +
                "<div>CRM の今の値：<b>" + esc(fmtVal(f, c.crm)) + "</b>（ほかの方が変更）</div>" +
                "<div>あなたが入れた値：<b>" + esc(fmtVal(f, mine)) + "</b></div>" +
                "<button type='button' class='rs-btn' data-rs='crm' data-id='" + esc(row.id) + "' data-api='" + esc(api) + "'>CRM の値にする</button>" +
                "<button type='button' class='rs-btn' data-rs='mine' data-id='" + esc(row.id) + "' data-api='" + esc(api) + "'>自分の値で上書きする</button></div>";
        });
        return h;
    }
    function resolveRow(id, api, choice) {
        var row = null;
        state.rows.forEach(function (r) { if (String(r.id) === String(id)) row = r; });
        if (!row) return;
        var m = state.meta[row.id];
        if (!m || !m.conflicts || !m.conflicts[api]) return;
        var c = m.conflicts[api];
        if (choice === "crm") delete m.edits[api];                       // 基準は最新なので、入力を捨てれば CRM の値
        else if (!Object.prototype.hasOwnProperty.call(m.edits, api)) m.edits[api] = c.mine;
        delete m.conflicts[api];
        if (!hasConflicts(m)) {
            m.conflicts = null;
            m.status = ""; m.msg = "";
            repaint(row);
            if (Object.keys(m.edits).length) saveRow(row);              // 選び終えたら送り直す（最新と改めて比べる）
            else { m.status = "warn"; m.msg = "CRM の値にしました"; repaint(row); }
            return;
        }
        repaint(row);
    }

    // ---- 自動の読み直し（3分ごと。未保存・編集中・保存中・止まった行・選び直しが1つも無いときだけ）
    // 画面が見えていないときは止め、見えたらすぐ1回読む。選んでいるセル・スクロール・絞り込みは保つ。
    // 値が変わったセルは数秒だけ淡く色を付ける。間隔は js/config.js の refreshMs（既定 3分）
    var FLASH_MS = 4000;  // 読み直しで変わったセルに色を付けておく時間
    function refreshEvery() { return CFG.refreshMs || 180000; }
    function hhmm(t) { var d = new Date(t); return pad2(d.getHours()) + ":" + pad2(d.getMinutes()); }
    function markRefreshed() { state.lastRefresh = Date.now(); state.refreshSkip = ""; showRefreshInfo(); }
    function showRefreshInfo() {
        var t = state.lastRefresh ? "最新に更新: " + hhmm(state.lastRefresh) : "";
        var skip = state.refreshSkip ? "（" + state.refreshSkip + "）" : "";
        ["refresh-info", "detail-refresh"].forEach(function (id) {
            var el = $(id);
            if (!el) return;
            el.innerHTML = esc(t) + (skip ? " <span class='skip'>" + esc(skip) + "</span>" : "");
        });
    }
    // 読み直しを見送る理由（無ければ ""）
    function refreshBlocker() {
        if (!state.user || state.listLoading) return "読み込み中のため";
        if (!$("view-message").hidden) return "読み込み中のため";
        if (!$("view-detail").hidden) {
            var cur = state.cur;
            if (!cur) return "読み込み中のため";
            if (state.saving || cur.taskBusy) return "保存中のため";
            if (cur.conflicts && Object.keys(cur.conflicts).length) return "選び直しの途中のため";
            if (Object.keys(changedFields()).length) return "保存していない入力があるため";
            if (cur.lkOpen) return "商談を探している途中のため";
            return "";
        }
        if (state.editing) return "入力中のため";
        if (state.pendingLeave || $("leave-cancel")) return "確かめの途中のため";
        var why = "";
        Object.keys(state.meta || {}).forEach(function (id) {
            var m = state.meta[id];
            if (!m || why) return;
            if (m.saving) why = "保存中の行があるため";
            else if (hasConflicts(m)) why = "選び直しの途中の行があるため";
            else if (m.status === "error" || m.needReload) why = "保存できなかった行があるため";
            else if (Object.keys(m.edits).length) why = "保存していない入力があるため";
        });
        return why;
    }
    function refreshTick(force) {
        if (document.hidden) return;
        if (!force && state.lastRefresh && Date.now() - state.lastRefresh < refreshEvery()) return;
        var why = refreshBlocker();
        if (why) {
            var msg = why + "、自動の更新を見送っています";
            if (state.refreshSkip !== msg) { state.refreshSkip = msg; showRefreshInfo(); }
            return;
        }
        autoRefresh();
    }
    function changedByRefresh(row, c) {
        var fl = state.flashChanged && state.flashChanged[row.id], now = Date.now();
        if (!fl) return false;
        function on(k) { return !!fl[k] && fl[k] > now; }
        if (on("*")) return true;
        if (c.head) return false;
        if (c.tasks) return on("__tasks");
        if (c.extra) return on(c.extra);
        return !!(c.f && on(c.f.api));
    }
    async function autoRefresh() {
        if (state.refreshing) return;
        if (!$("view-detail").hidden) { await refreshDetail(); return; }
        // 読み直すのは表示中のページだけ（v=20261214a）
        if (state.page === "dash") { await refreshDash(); return; }
        var listSeq0 = state.listSeq, mySeq = ++state.refreshSeq;
        state.refreshing = true;
        var got;
        try { got = await fetchRows(); }
        catch (e) {
            state.refreshing = false;
            if (mySeq === state.refreshSeq && listSeq0 === state.listSeq) {
                state.lastRefresh = Date.now();        // 失敗しても次は3分後（毎回たたかない）
                state.refreshSkip = "自動の更新に失敗しました（" + errText(e) + "）";
                showRefreshInfo();
            }
            return;
        }
        state.refreshing = false;
        // 読んでいる間に手で読み直した・1台の画面に移った・入力を始めた → この結果は捨てる
        if (mySeq !== state.refreshSeq || listSeq0 !== state.listSeq || $("view-list").hidden || refreshBlocker()) return;
        // 変わったセルを調べる
        var old = {};
        state.rows.forEach(function (r) { old[r.id] = r; });
        var changes = {};
        got.rows.forEach(function (nr) {
            var o = old[nr.id];
            if (!o) { changes[nr.id] = { "*": true }; return; }
            var cs = {};
            CFG.fields.forEach(function (f) {
                if (!f.api || !exists(f.api)) return;
                if (cmpValue(f, o) !== cmpValue(f, nr)) cs[f.api] = true;
                // 参照は id が同じでも、両方で名前を読めていれば名前の変化も知らせる
                else if (f.kind === "lookup" && got.names && lookupText(o, f.api) !== "—" && lookupText(o, f.api) !== lookupText(nr, f.api)) cs[f.api] = true;
            });
            [CFG.staffField, CFG.storeField].forEach(function (k) { if (norm(o[k]) !== norm(nr[k])) cs[k] = true; });
            if (got.tasks && state.taskSum) {
                var a0 = state.taskSum[idOnly(nr.id)] || { n: 0, due: "" }, a1 = got.tasks[idOnly(nr.id)] || { n: 0, due: "" };
                if (a0.n !== a1.n || a0.due !== a1.due) cs.__tasks = true;
            }
            if (Object.keys(cs).length) changes[nr.id] = cs;
        });
        // 位置を控える
        var pos = captureListPos();
        // 差し替える（行ごとの状態 meta は id で引くので保つ。無くなった行のものは消す）
        var seq = ++state.listSeq;
        got.rows.forEach(function (r) { r.__gen = seq; });
        var ids = {};
        got.rows.forEach(function (r) { ids[r.id] = true; });
        Object.keys(state.meta || {}).forEach(function (id) { if (!ids[id]) delete state.meta[id]; });
        state.rows = got.rows;
        state.namesInList = got.names;
        state.truncated = got.truncated;
        if (got.page === "open") state.openCache = { rows: got.rows, at: Date.now(), exServer: got.exServer, truncated: got.truncated };
        // タスクが一時的に読めなかったときは前回の値を保つ（列を「—」にしない。警告だけ出す）
        if (got.tasks || !taskCfg()) state.taskSum = got.tasks;
        var until = Date.now() + FLASH_MS, keepFl = {};
        Object.keys(state.flashChanged || {}).forEach(function (id) {
            if (!ids[id]) return;
            var o = state.flashChanged[id], k2 = {};
            Object.keys(o).forEach(function (k) { if (o[k] > Date.now()) k2[k] = o[k]; });
            if (Object.keys(k2).length) keepFl[id] = k2;
        });
        Object.keys(changes).forEach(function (id) {
            keepFl[id] = keepFl[id] || {};
            Object.keys(changes[id]).forEach(function (k) { keepFl[id][k] = until; });
        });
        state.flashChanged = keepFl;
        markRefreshed();
        if (taskCfg() && !got.tasks) {
            state.refreshSkip = state.taskSum ? "タスクを読み直せませんでした。タスクの列は前回の値" : "タスクを読めませんでした。列は「—」";
            showRefreshInfo();
        }
        fillSelectors();
        renderList();
        restoreListPos(pos);
        if (Object.keys(changes).length) {
            clearTimeout(state.flashTimer);
            state.flashTimer = setTimeout(function () {
                if (state.gridMode) state.gridView.forEach(function (r, i) { updateRow(i); });
                document.querySelectorAll(".car-changed").forEach(function (el) { el.classList.remove("car-changed"); });
            }, FLASH_MS + 50);
        }
    }
    // ダッシュボードの自動の読み直し（未納車と納車済みの今月・先月を読み直す。使い回しはしない）
    async function refreshDash() {
        var listSeq0 = state.listSeq, mySeq = ++state.refreshSeq, y = window.scrollY;
        state.refreshing = true;
        var got;
        try { got = await fetchDash(true); }
        catch (e) {
            state.refreshing = false;
            if (mySeq === state.refreshSeq && listSeq0 === state.listSeq) {
                state.lastRefresh = Date.now();        // 失敗しても次は3分後（毎回たたかない）
                state.refreshSkip = "自動の更新に失敗しました（" + errText(e) + "）";
                showRefreshInfo();
            }
            return;
        }
        state.refreshing = false;
        if (mySeq !== state.refreshSeq || listSeq0 !== state.listSeq || $("view-list").hidden || state.page !== "dash") return;
        state.dash = got;
        markRefreshed();
        fillSelectors();
        renderList();
        window.scrollTo(0, y);
    }

    // 一覧（表・カード）の見えている位置と選んでいるセルを控える／戻す（自動の読み直し・1台の画面から戻ったとき）
    function captureListPos() {
        var wrap = $("grid-wrap");
        var p = { left: wrap ? wrap.scrollLeft : 0, top: wrap ? wrap.scrollTop : 0, winY: window.scrollY,
            hadFocus: !!wrap && document.activeElement === wrap, activeId: null, activeC: null, activeKey: "" };
        if (state.gridMode && state.active && state.gridView[state.active.r]) {
            p.activeId = state.gridView[state.active.r].id; p.activeC = state.active.c;
            p.activeKey = colKey(state.gridCols[state.active.c]);   // 列の固定で位置が変わっても同じ列を選び直す
        }
        return p;
    }
    function restoreListPos(p) {
        if (!p) return;
        if (state.gridMode) {
            var wrap = $("grid-wrap");
            if (wrap) { wrap.scrollLeft = p.left; wrap.scrollTop = p.top; }
            if (p.activeId !== null) {
                var ri = -1;
                state.gridView.forEach(function (r, i) { if (String(r.id) === String(p.activeId)) ri = i; });
                var ci = -1;
                if (p.activeKey) state.gridCols.forEach(function (c, i) { if (colKey(c) === p.activeKey) ci = i; });
                if (ci === -1) ci = Math.min(p.activeC, state.gridCols.length - 1);
                if (ri !== -1) setActive(ri, ci, true);
            }
            if (p.hadFocus && wrap) wrap.focus({ preventScroll: true });
        }
        window.scrollTo(0, p.winY);
    }

    // 1台の画面の自動の読み直し（入力が無いときだけ。値が変わった項目に数秒だけ色を付ける）
    async function refreshDetail() {
        var cur = state.cur, vseq = state.viewSeq, y = window.scrollY;
        if (!cur) return;
        state.refreshing = true;
        var fresh;
        try { fresh = await getOne(CFG.module, cur.id); }
        catch (e) {
            state.refreshing = false;
            state.lastRefresh = Date.now();
            state.refreshSkip = "自動の更新に失敗しました（" + errText(e) + "）";
            showRefreshInfo();
            return;
        }
        state.refreshing = false;
        if (state.cur !== cur || state.viewSeq !== vseq || refreshBlocker()) return;
        // タスクも一緒に読み直す（足す・完了にする操作が始まっていれば、その後の読み直しに任せる）
        if (!cur.taskBusy) loadTasks(true);
        var changed = changedFields2(fresh, cur.base);
        // 参照は id が同じでも名前（商談名）が変わっていれば描き直す
        var nameChanged = CFG.fields.some(function (f) { return f.kind === "lookup" && exists(f.api) && lookupText(cur.base, f.api) !== lookupText(fresh, f.api); });
        var editorVal = $("editor-input").value;
        cur.base = fresh;
        if (!changed.length && !nameChanged) { markRefreshed(); return; } // 変わっていなければ描き直さない（色も保つ）
        renderDetail();
        $("editor-input").value = editorVal;
        window.scrollTo(0, y);
        state.listStale = true;
        markRefreshed();
        changed.forEach(function (f) {
            var el = document.querySelector("#items .item[data-item='" + f.api + "']");
            if (el) el.classList.add("item-changed");
        });
        if (changed.length) {
            clearTimeout(state.flashTimer);
            state.flashTimer = setTimeout(function () { document.querySelectorAll(".item-changed").forEach(function (el) { el.classList.remove("item-changed"); }); }, FLASH_MS);
        }
    }

    // ---------------------------------------------------------------- ② 1台の画面
    async function getOne(module, id) {
        var res = await ZOHO.CRM.API.getRecord({ Entity: module, RecordID: id });
        if (res && Array.isArray(res.data) && res.data[0]) return res.data[0];
        throw (res || "レコードを読めませんでした");
    }

    async function openCar(id) {
        var seq = ++state.viewSeq;
        // 一覧から開くときは、一覧の位置と選んでいるセルを控える（「← 一覧」で戻す。1台の画面での開き直しでは控え直さない）
        if (!$("view-list").hidden) state.listPos = captureListPos();
        // 一覧の読み込みの途中なら、その結果は捨てる（遅れて返って画面が一覧に戻らないように）。戻ったときに読み直す
        if (state.listLoading) { state.listSeq++; state.listLoading = false; state.listStale = true; }
        state.cur = null;
        show("view-detail");
        setNotice("detail-notice", "", "");
        $("detail-title").textContent = "読み込んでいます…";
        $("detail-stage").innerHTML = "";
        $("detail-sub").textContent = "";
        $("items").innerHTML = "";
        $("save-bar").hidden = true;
        $("tasks").hidden = true;
        var rec;
        try { rec = await getOne(CFG.module, id); }
        catch (e) {
            if (seq !== state.viewSeq) return;
            $("detail-title").textContent = "";
            setNotice("detail-notice", "error", "この車両を読めませんでした（" + esc(errText(e)) + "）。");
            return;
        }
        if (seq !== state.viewSeq) return; // 別の車両・一覧に移った
        state.cur = { id: id, base: rec, values: {}, seq: seq, tasks: null, tasksErr: "", taskSeq: 0, taskBusy: false, whoTouched: false };
        renderDetail();
        initTaskForm();
        loadTasks(false);
    }

    // ---------------------------------------------------------------- ② の中のタスク
    // その車のタスク（未完了・完了）を出し、「完了にする」と「タスクを足す」を置く。
    // 足すのは insertRecord（What_Id = 受注車両の id、$se_module = 受注車両）、完了は updateRecord で状態を完了に。
    // 担当者（Owner）は今のログインのまま。「誰の分か」は説明の先頭行「担当: 名前」に書く（既定は「入れた方」）。
    // 送っている間はタスクの欄と「← 一覧」を止める（二重押し防止）。結果は画面の中で知らせる
    var TASK_DONE_SHOW = 10;   // 完了したタスクは新しい順にこの件数まで出す
    function taskDefaultWho() {
        if (editorReady()) { var e = String($("editor-input").value || "").trim(); if (e) return e; }
        var top = String($("grid-editor").value || "").trim();
        if (top) return top;
        if (state.staff && state.staff !== "__none__") return state.staff;
        return state.cur ? norm(state.cur.base[CFG.staffField]) : "";
    }
    function initTaskForm() {
        var T = taskCfg();
        $("tasks").hidden = !T;
        if (!T) return;
        $("task-subject").value = "";
        $("task-due").value = "";
        $("task-who").value = taskDefaultWho();
        setTaskMsg("", "");
        $("tasks-count").textContent = "";
        $("tasks-list").innerHTML = "<div class='loading'>タスクを読んでいます…</div>";
        setTaskBusy(false);
    }
    function setTaskMsg(kind, html) { setNotice("tasks-msg", kind, html); }
    function setTaskBusy(on) {
        var cur = state.cur;
        if (cur) cur.taskBusy = on;
        syncTaskControls();
    }
    // タスクの欄と「← 一覧」は、タスクを送っている間も車を保存している間（state.saving）も止める
    function syncTaskControls() {
        var off = !!(state.cur && state.cur.taskBusy) || state.saving;
        $("tasks").classList.toggle("busy", off);
        $("tasks").querySelectorAll("input, button").forEach(function (el) { el.disabled = off; });
        $("back-btn").disabled = off;
    }
    function isDoneTask(t) { return norm(t.Status) === taskCfg().doneStatus; }
    function updateTaskSum(id, list) {
        if (!state.taskSum) return;   // 一覧で読めていないときは「—」のまま（読み直すと出る）
        var s = { n: 0, due: "" };
        list.forEach(function (t) {
            if (isDoneTask(t)) return;
            s.n++;
            var d = dateOnly(t.Due_Date);
            if (d && (!s.due || d < s.due)) s.due = d;
        });
        state.taskSum[idOnly(id)] = s;
    }
    // 読み直す。true = 読めた / false = 読めなかった / null = 別の車・後の読み込みに替わった
    async function loadTasks(quiet) {
        var cur = state.cur, T = taskCfg();
        if (!cur || !T) return null;
        var seq = ++cur.taskSeq;
        var list;
        try {
            list = await coqlPaged("select id, Subject, Due_Date, Status, Description, Closed_Time from " + T.module +
                " where What_Id in ('" + idOnly(cur.id) + "') order by id asc", MAX_ROWS);
        } catch (e) {
            if (state.cur !== cur || cur.taskSeq !== seq) return null;
            cur.tasksErr = errText(e);
            if (!quiet || !cur.tasks) renderTasks();
            else { state.refreshSkip = "タスクを読み直せませんでした（" + cur.tasksErr + "）"; showRefreshInfo(); }
            return false;
        }
        if (state.cur !== cur || cur.taskSeq !== seq) return null;
        var before = JSON.stringify(cur.tasks || null);
        cur.tasks = list;
        cur.tasksErr = "";
        updateTaskSum(cur.id, list);
        renderTasks();
        if (quiet && before !== "null" && before !== JSON.stringify(list)) {
            var box = $("tasks");
            box.classList.add("item-changed");
            setTimeout(function () { box.classList.remove("item-changed"); }, FLASH_MS);
        }
        return true;
    }
    function renderTasks() {
        var cur = state.cur, T = taskCfg();
        if (!cur || !T) return;
        if (!cur.tasks) {
            $("tasks-count").textContent = "";
            $("tasks-list").innerHTML = cur.tasksErr
                ? "<div class='task-err'>タスクを読めませんでした（" + esc(cur.tasksErr) + "）。 <button type='button' class='btn-sub' id='task-reload'>読み直す</button></div>"
                : "<div class='loading'>タスクを読んでいます…</div>";
            setTaskBusy(cur.taskBusy);
            return;
        }
        var today = todayStr();
        var open = cur.tasks.filter(function (t) { return !isDoneTask(t); }).sort(function (a, b) {
            var da = dateOnly(a.Due_Date), db = dateOnly(b.Due_Date);
            if (da && !db) return -1;
            if (!da && db) return 1;
            if (da !== db) return da < db ? -1 : 1;
            return String(a.id) < String(b.id) ? -1 : 1;
        });
        var done = cur.tasks.filter(isDoneTask).sort(function (a, b) {
            var ca = norm(a.Closed_Time), cb = norm(b.Closed_Time);
            return ca === cb ? 0 : (ca < cb ? 1 : -1);
        });
        $("tasks-count").textContent = "未完了 " + open.length + " 件" + (done.length ? "・完了 " + done.length + " 件" : "");
        function rowHtml(t, isOpen) {
            var d = dateOnly(t.Due_Date), over = isOpen && d && d < today;
            var who = taskWho(t.Description);
            return "<div class='task-row" + (isOpen ? "" : " task-done") + (over ? " task-over" : "") + "'>" +
                "<span class='task-subj'>" + esc(norm(t.Subject) || "（件名なし）") + "</span>" +
                "<span class='task-due'>" + (d ? "期限 " + esc(fmtDate(d)) + (over ? "（期限切れ）" : "") : "期限なし") + "</span>" +
                "<span class='task-who'>" + (who ? esc(who) + " の分" : "誰の分か未記入") + "</span>" +
                "<span class='task-st'>" + esc(norm(t.Status)) + (!isOpen && norm(t.Closed_Time) ? "（" + esc(fmtDateTime(t.Closed_Time)) + "）" : "") + "</span>" +
                (isOpen ? "<button type='button' class='btn-sub task-done-btn' data-task='" + esc(t.id) + "'>完了にする</button>" : "") +
                "</div>";
        }
        var h = "";
        if (!open.length) h += "<div class='task-none'>未完了のタスクはありません。</div>";
        open.forEach(function (t) { h += rowHtml(t, true); });
        if (done.length) {
            h += "<div class='task-sub'>完了したタスク" + (done.length > TASK_DONE_SHOW ? "（新しい " + TASK_DONE_SHOW + " 件）" : "") + "</div>";
            done.slice(0, TASK_DONE_SHOW).forEach(function (t) { h += rowHtml(t, false); });
        }
        $("tasks-list").innerHTML = h;
        setTaskBusy(cur.taskBusy);   // 描き直したボタンにも止めを効かせる
    }
    async function addTask() {
        var cur = state.cur, T = taskCfg();
        if (!cur || !T || cur.taskBusy || state.saving) return;   // 車の保存中は足さない
        var subj = String($("task-subject").value || "").trim();
        if (!subj) { setTaskMsg("warn", "件名を入れてください。"); $("task-subject").focus(); return; }
        var due = String($("task-due").value || "").trim();
        if (due && !/^\d{4}-\d{2}-\d{2}$/.test(due)) { setTaskMsg("warn", "期限の日付が読めません。選び直してください。"); return; }
        var who = String($("task-who").value || "").trim();
        var data = { Subject: subj, Status: T.openStatus, What_Id: String(cur.id), $se_module: CFG.module };
        if (due) data.Due_Date = due;
        if (who) data.Description = T.whoPrefix + who;
        setTaskMsg("", "");
        setTaskBusy(true);
        try {
            var res = await ZOHO.CRM.API.insertRecord({ Entity: T.module, APIData: data, Trigger: CFG.trigger });
            var r0 = res && res.data && res.data[0];
            if (!r0 || String(r0.code || "").toUpperCase() !== "SUCCESS") throw (r0 || res || "応答がありませんでした");
        } catch (e) {
            if (state.cur !== cur) { state.listStale = true; return; }   // 入ったかもしれない。一覧の件数は次に戻ったとき読み直す
            setTaskBusy(false);
            setTaskMsg("error", "タスクを足せませんでした（" + esc(errText(e)) + "）。入れた内容は残っています。もう一度押してください。");
            return;
        }
        // ここから先は CRM に入った後。別の画面に移っていたら、一覧の件数が古いので読み直しの印を付ける
        if (state.cur !== cur) { state.listStale = true; return; }
        $("task-subject").value = "";
        $("task-due").value = "";
        var ok = await loadTasks(true);
        if (state.cur !== cur) { state.listStale = true; return; }
        setTaskBusy(false);
        if (ok) setTaskMsg("ok", "タスクを足しました（" + esc(subj) + "）。");
        else { state.listStale = true; setTaskMsg("warn", "タスクを足しました（" + esc(subj) + "）。ただし、タスクの一覧を読み直せませんでした。"); }
    }
    async function completeTask(taskId) {
        var cur = state.cur, T = taskCfg();
        if (!cur || !T || cur.taskBusy || state.saving) return;   // 車の保存中は完了にしない
        var t = null;
        (cur.tasks || []).forEach(function (x) { if (String(x.id) === String(taskId)) t = x; });
        if (!t) return;
        setTaskMsg("", "");
        setTaskBusy(true);
        try {
            var res = await ZOHO.CRM.API.updateRecord({ Entity: T.module, APIData: { id: String(t.id), Status: T.doneStatus }, Trigger: CFG.trigger });
            var r0 = res && res.data && res.data[0];
            if (!r0 || String(r0.code || "").toUpperCase() !== "SUCCESS") throw (r0 || res || "応答がありませんでした");
        } catch (e) {
            if (state.cur !== cur) { state.listStale = true; return; }
            setTaskBusy(false);
            setTaskMsg("error", "完了にできませんでした（" + esc(errText(e)) + "）。もう一度押してください。");
            return;
        }
        if (state.cur !== cur) { state.listStale = true; return; }
        var ok = await loadTasks(true);
        if (state.cur !== cur) { state.listStale = true; return; }
        setTaskBusy(false);
        var name = esc(norm(t.Subject) || "件名なし");
        if (ok) setTaskMsg("ok", "完了にしました（" + name + "）。");
        else { state.listStale = true; setTaskMsg("warn", "完了にしました（" + name + "）。ただし、タスクの一覧を読み直せませんでした。"); }
    }

    function baseValue(f, rec) {
        if (f.kind === "bool") return normBool(rec[f.api]);
        if (f.kind === "date") return dateOnly(rec[f.api]);
        // 参照は id で比べる（COQL は id だけ、getRecord は名前も返すので、名前では比べられない）
        if (f.kind === "lookup") return lookupId(rec, f.api);
        // 複数行の項目は改行を \n にそろえる（textarea の value は \r\n を \n にするので、開いただけで「変更あり」にしない）
        if (f.multiline) return String(norm(rec[f.api])).replace(/\r\n?/g, "\n");
        return norm(rec[f.api]);
    }

    function renderDetail() {
        var cur = state.cur, rec = cur.base, p = progressOf(rec);
        $("detail-title").textContent = (norm(rec[CFG.customerField]) || "（顧客名なし）") + "　" + norm(rec[CFG.vehicleField]);
        $("detail-sub").textContent = "進み具合 " + p.n + "/" + p.m + (norm(rec[CFG.staffField]) ? "　担当 " + norm(rec[CFG.staffField]) : "");
        cur.values = {};
        cur.lkOpen = null;   // 参照を探す欄は描き直しで閉じる
        var h = "";
        CFG.fields.forEach(function (f) {
            if (!exists(f.api)) return;
            h += "<div class='item item-" + f.kind + (f.choose ? " item-choose" : "") + "' data-item='" + esc(f.api) + "'><label class='item-label' for='in-" + f.key + "'>" + esc(f.label) +
                (f.note ? "<small>" + esc(f.note) + "</small>" : "") + "</label><div class='item-input'>";
            if (f.kind === "lookup" && f.choose) {
                // 選べる参照（v=20261214c）。選んだ id は隠しの入力欄に持ち、ほかの入力と同じく「未保存」の変更として保存で送る
                var lid = baseValue(f, rec), lname = lookupText(rec, f.api);
                cur.values[f.api] = lid;
                cur.lookupNames = cur.lookupNames || {};
                if (lid && lname && lname !== "—") cur.lookupNames[lid] = lname;
                h += "<input type='hidden' class='lk-val' id='in-" + f.key + "' data-api='" + esc(f.api) + "' value='" + esc(lid) + "'>" +
                    "<span class='ro lk-name' data-lk-name='" + esc(f.api) + "'></span>" +
                    "<button type='button' class='btn-sub lk-btn' data-lk-open='" + esc(f.api) + "'>選ぶ</button>" +
                    "<button type='button' class='btn-sub lk-btn' data-lk-clear='" + esc(f.api) + "'>外す</button>" +
                    "<div class='lk-pick' data-lk-pick='" + esc(f.api) + "' hidden></div>";
            } else if (f.kind === "lookup") {
                var lt = lookupText(rec, f.api);
                h += "<span class='ro'>" + esc(lt || "（紐づけなし）") + "</span>";
            } else if (f.kind === "display") {
                var dv = f.date ? fmtDate(rec[f.api]) : norm(rec[f.api]);
                h += "<span class='ro'>" + esc(dv || "—") + "</span>";
            } else if (f.kind === "number") {
                var nv = norm(rec[f.api]);
                if (nv !== "" && !isNaN(Number(nv))) nv = String(Math.round(Number(nv)));
                h += "<span class='ro'>" + esc(nv === "" ? "—" : nv) + "</span>";
            } else {
                var v = baseValue(f, rec);
                cur.values[f.api] = v;
                if (f.kind === "date") {
                    h += "<input type='date' id='in-" + f.key + "' data-api='" + esc(f.api) + "' value='" + esc(v) + "'>" +
                        "<button type='button' class='clear' data-clear='" + esc(f.api) + "' aria-label='消す'>消す</button>";
                } else if (f.kind === "text" && f.multiline) {
                    // 複数行の項目（textarea）は複数行の入力欄で、改行をそのまま保つ
                    h += "<textarea id='in-" + f.key + "' data-api='" + esc(f.api) + "' maxlength='" + (f.maxLength || 2000) + "' rows='3'>\n" + esc(v) + "</textarea>"; // 先頭の \n は HTML が捨てる（値の先頭の改行を保つため）
                } else if (f.kind === "text" && /[\r\n]/.test(v)) {
                    // 1行の入力欄は改行を落とすので、開いただけで「変更あり」になり、保存で改行が消える。
                    // 改行を含む値は表示だけにして送らない（直すのは CRM の画面で）
                    delete cur.values[f.api];
                    h += "<span class='ro ro-multi'>" + esc(v) + "</span><small class='ro-note'>改行を含むため、ここでは直せません（CRM の画面で直してください）</small>";
                } else if (f.kind === "text") {
                    h += "<input type='text' id='in-" + f.key + "' data-api='" + esc(f.api) + "' maxlength='" + (f.maxLength || 255) + "' value='" + esc(v) + "'>";
                } else if (f.kind === "bool") {
                    h += "<label class='check'><input type='checkbox' id='in-" + f.key + "' data-api='" + esc(f.api) + "'" + (v ? " checked" : "") + "> 済</label>";
                } else if (f.kind === "pick") {
                    var opts = f.options.slice();
                    // CRM の今の値が対応表に無い（選択肢が変わった）ときは、消さずに出す
                    if (v && opts.indexOf(v) === -1) opts.push(v);
                    if (opts.length <= 3) {
                        h += "<div class='pills' id='in-" + f.key + "' data-api='" + esc(f.api) + "'>";
                        opts.forEach(function (o) {
                            h += "<button type='button' class='pill" + (o === v ? " on" : "") + "' data-api='" + esc(f.api) + "' data-val='" + esc(o) + "'>" + esc(o) + "</button>";
                        });
                        h += "</div>";
                    } else {
                        h += "<select id='in-" + f.key + "' data-api='" + esc(f.api) + "'><option value=''>（未選択）</option>";
                        opts.forEach(function (o) { h += "<option value='" + esc(o) + "'" + (o === v ? " selected" : "") + ">" + esc(o) + "</option>"; });
                        h += "</select>";
                    }
                }
            }
            h += "</div></div>";
        });
        $("items").innerHTML = h;
        CFG.fields.forEach(function (f) { if (f.kind === "lookup" && f.choose && exists(f.api)) syncLookupView(f.api); });

        // 入れた方
        var ed = $("editor-wrap");
        if (editorReady()) {
            ed.hidden = false;
            var top = String($("grid-editor").value || "").trim();
            var lock = lockedEditor();
            var def = lock || top || norm(rec[CFG.staffField]);
            $("editor-input").value = def;
            $("editor-input").readOnly = !!lock;
            $("editor-input").title = lock ? "担当で絞っている間は、担当のお名前で記録します" : "";
            var last = norm(rec[CFG.editorField]);
            $("editor-last").textContent = last ? "前回アプリで入れた方: " + last + (editedAtReady() && norm(rec[CFG.editedAtField]) ? "（" + fmtDateTime(rec[CFG.editedAtField]) + "）" : "") : "";
        } else {
            ed.hidden = true;
        }
        $("save-bar").hidden = false;
        updateDirty();
    }

    function currentValues() {
        var out = {};
        document.querySelectorAll("#items [data-api]").forEach(function (el) {
            var api = el.getAttribute("data-api");
            if (el.classList.contains("pill") || el.classList.contains("clear")) return;
            if (el.classList.contains("pills")) {
                var on = el.querySelector(".pill.on");
                out[api] = on ? on.getAttribute("data-val") : "";
            } else if (el.type === "checkbox") out[api] = el.checked;
            else out[api] = String(el.value || "");
        });
        return out;
    }

    function changedFields() {
        var now = currentValues(), base = state.cur ? state.cur.values : {}, diff = {};
        Object.keys(now).forEach(function (api) { if (now[api] !== base[api]) diff[api] = now[api]; });
        return diff;
    }

    // 1台の画面の上部の納車ステージのチップ（v=20261214a）。入力欄で選び直したらすぐ変わる（未保存の値で出す）
    function updateDetailStage() {
        var el = $("detail-stage"), a = stageApi();
        if (!el) return;
        if (!state.cur || !a) { el.innerHTML = ""; return; }
        var now = currentValues();
        var v = Object.prototype.hasOwnProperty.call(now, a) ? now[a] : norm(state.cur.base[a]);
        el.innerHTML = stageChip(v);
    }

    function updateDirty() {
        updateDetailStage();
        var n = Object.keys(changedFields()).length;
        var b = $("save-btn");
        b.disabled = n === 0;
        b.textContent = n ? "保存する（" + n + " 項目）" : "変更なし";
    }

    function labelOf(api) {
        for (var i = 0; i < CFG.fields.length; i++) if (CFG.fields[i].api === api) return CFG.fields[i].label;
        return api;
    }
    function toSend(api, v) {
        if (typeof v === "boolean") return v;
        v = String(v).trim();
        // 参照は { id } で送り、外すときは null（v=20261214c）
        if (fieldOf(api).kind === "lookup") return v === "" ? null : { id: v };
        return v === "" ? null : v;
    }
    function sameValue(api, sent, got) {
        var f = null;
        CFG.fields.forEach(function (x) { if (x.api === api) f = x; });
        if (f && f.kind === "lookup") return (sent && sent.id ? String(sent.id) : "") === lookupId(got, api);
        var g = f ? baseValue(f, got) : norm(got[api]);
        if (typeof g === "string") g = g.trim();
        return (sent === null ? "" : sent) === g;
    }

    // 1台の画面の入力欄に値を入れる（選び直しで「CRM の値にする」とき・最新にそろえるとき）
    function setInputValue(api, v) {
        var el = document.querySelector("#items [data-api='" + api + "']");
        if (!el) return;
        if (el.classList.contains("pills")) {
            el.querySelectorAll(".pill").forEach(function (b) { b.classList.toggle("on", b.getAttribute("data-val") === v); });
        } else if (el.type === "checkbox") el.checked = !!v;
        else if (el.tagName === "SELECT") {
            if (v && !Array.prototype.some.call(el.options, function (o) { return o.value === v; })) {
                var op = document.createElement("option"); op.value = v; op.textContent = v; el.appendChild(op);
            }
            el.value = v || "";
        } else el.value = v || "";
        if (el.classList.contains("lk-val")) syncLookupView(api);
    }

    // ---- 参照を選ぶ（商談データ。v=20261214c）
    // 名前は、開いたときの参照の名前・探した候補の商談名から引く（id だけ分かって名前が無ければ「—」）
    function lookupLabel(api, id) {
        if (!id) return "（紐づけなし）";
        var cur = state.cur;
        if (cur && cur.lookupNames && cur.lookupNames[id]) return cur.lookupNames[id];
        if (cur && lookupId(cur.base, api) === id) { var t = lookupText(cur.base, api); if (t) return t; }
        return "—";
    }
    function lkEl(attr, api) { return document.querySelector("#items [" + attr + "='" + api + "']"); }
    function syncLookupView(api) {
        var inp = document.querySelector("#items input.lk-val[data-api='" + api + "']");
        if (!inp) return;
        var id = String(inp.value || ""), base = state.cur ? String(state.cur.values[api] || "") : "";
        var nm = lkEl("data-lk-name", api);
        if (nm) nm.textContent = lookupLabel(api, id) + (id !== base ? "（未保存）" : "");
        var clr = lkEl("data-lk-clear", api);
        if (clr) clr.hidden = !id;
    }
    function setLookup(api, id) {
        var inp = document.querySelector("#items input.lk-val[data-api='" + api + "']");
        if (!inp) return;
        inp.value = id || "";
        syncLookupView(api);
        updateDirty();
    }
    function closeLookupPick(api) {
        var box = lkEl("data-lk-pick", api);
        if (box) { box.hidden = true; box.innerHTML = ""; }
        if (state.cur) state.cur.lkOpen = null;
    }
    function openLookupPick(api) {
        var cur = state.cur, f = fieldOf(api), box = lkEl("data-lk-pick", api);
        if (!cur || !f.choose || !box || state.saving) return;
        if (cur.lkOpen === api && !box.hidden) { closeLookupPick(api); return; }   // もう一度押すと閉じる
        var now = currentValues(), src = f.choose.queryFrom;
        var q0 = src ? (Object.prototype.hasOwnProperty.call(now, src) ? now[src] : norm(cur.base[src])) : "";
        q0 = String(q0 || "").replace(/[\r\n]+/g, " ").trim();
        cur.lkOpen = api;
        box.hidden = false;
        box.innerHTML = "<div class='lk-search'>" +
            "<input type='text' class='lk-q' data-lk-q='" + esc(api) + "' maxlength='100' autocomplete='off' placeholder='商談名・お客様のお名前など' value='" + esc(q0) + "'>" +
            "<button type='button' class='btn-sub lk-btn' data-lk-go='" + esc(api) + "'>探す</button>" +
            "<button type='button' class='btn-sub lk-btn' data-lk-close='" + esc(api) + "'>閉じる</button></div>" +
            "<div class='lk-res' data-lk-res='" + esc(api) + "'></div>";
        if (q0) searchLookup(api);
        else { var qi = lkEl("data-lk-q", api); if (qi) qi.focus(); }
    }
    async function searchLookup(api) {
        var cur = state.cur, f = fieldOf(api), res = lkEl("data-lk-res", api), qi = lkEl("data-lk-q", api);
        if (!cur || !f.choose || !res || !qi) return;
        var q = String(qi.value || "").trim();
        if (q.replace(/[\s　]/g, "").length < 2) { res.innerHTML = "<p class='lk-msg lk-warn'>探す言葉を2文字以上入れてください。</p>"; return; }
        var seq = cur.lkSeq = (cur.lkSeq || 0) + 1, max = f.choose.max || 20;
        res.innerHTML = "<p class='lk-msg'>探しています…</p>";
        var rows, more = false;
        try {
            var r = await ZOHO.CRM.API.searchRecord({ Entity: f.choose.module, Type: "word", Query: q, page: 1, per_page: max });
            if (r && Array.isArray(r.data)) {
                // 1件ずつのエラー（code が SUCCESS 以外で id が無い）は失敗として出す
                if (r.data.length && !r.data[0].id && r.data[0].code) throw r.data[0];
                rows = r.data;
            } else if (r && typeof r === "object" && r.code && String(r.code).toUpperCase() !== "SUCCESS") throw r;
            else rows = [];   // 当たりが無いと SDK は data を返さない（204）
            more = !!(r && r.info && r.info.more_records);
        } catch (e) {
            if (state.cur !== cur || cur.lkSeq !== seq || cur.lkOpen !== api) return;
            res.innerHTML = "<p class='lk-msg lk-err'>探せませんでした（" + esc(errText(e)) + "）。もう一度「探す」を押してください。</p>";
            return;
        }
        if (state.cur !== cur || cur.lkSeq !== seq || cur.lkOpen !== api) return;   // 閉じた・探し直した・別の車に移った
        if (!rows.length) { res.innerHTML = "<p class='lk-msg lk-warn'>「" + esc(q) + "」に当たる商談はありませんでした。言葉を変えて探してください。</p>"; return; }
        var vi = document.querySelector("#items input.lk-val[data-api='" + api + "']");
        var chosen = vi ? String(vi.value || "") : "";
        cur.lookupNames = cur.lookupNames || {};
        var h = "<p class='lk-msg'>" + rows.length + " 件" + (more ? "（ほかにもあります。言葉を足して絞ってください）" : "") + "。選ぶ商談を押してください（保存するまで CRM は変わりません）。</p><div class='lk-list'>";
        rows.forEach(function (d) {
            var id = String(d.id || "");
            if (!id) return;
            var name = norm(d.Deal_Name) || "（商談名なし）";
            cur.lookupNames[id] = name;
            var who = d.Contact_Name && typeof d.Contact_Name === "object" ? norm(d.Contact_Name.name) : norm(d.Contact_Name);
            var owner = d.Owner && typeof d.Owner === "object" ? norm(d.Owner.name) : norm(d.Owner);
            var sub = [];
            if (who) sub.push("顧客 " + who);
            if (norm(d.Stage)) sub.push(norm(d.Stage));
            if (owner) sub.push("担当 " + owner);
            if (norm(d.field)) sub.push(norm(d.field));
            if (norm(d.Created_Time)) sub.push("作成 " + fmtDate(d.Created_Time));
            h += "<button type='button' class='lk-cand" + (id === chosen ? " on" : "") + "' data-lk-choose='" + esc(api) + "' data-id='" + esc(id) + "'>" +
                "<b>" + esc(name) + "</b>" + (id === chosen ? "（選択中）" : "") + "<small>" + esc(sub.join("　")) + "</small></button>";
        });
        res.innerHTML = h + "</div>";
    }
    function showDetailConflicts() {
        var cur = state.cur;
        if (!cur || !cur.conflicts || !Object.keys(cur.conflicts).length) { setNotice("detail-notice", "", ""); return; }
        var now = currentValues();
        var h = "開いた後に、同じ項目をほかの方が変更しました。項目ごとに選んでください（選び終えるまで保存しません）。";
        Object.keys(cur.conflicts).forEach(function (api) {
            var f = fieldOf(api), c = cur.conflicts[api];
            var mine = Object.prototype.hasOwnProperty.call(now, api) ? now[api] : c.mine;
            h += "<div class='rs'><b>" + esc(f.label) + "</b>" +
                "<div>CRM の今の値：<b>" + esc(fmtVal(f, c.crm)) + "</b>（ほかの方が変更）</div>" +
                "<div>あなたが入れた値：<b>" + esc(fmtVal(f, mine)) + "</b></div>" +
                "<button type='button' class='btn-sub rs-d' data-rs='crm' data-api='" + esc(api) + "'>CRM の値にする</button> " +
                "<button type='button' class='btn-sub rs-d' data-rs='mine' data-api='" + esc(api) + "'>自分の値で上書きする</button></div>";
        });
        setNotice("detail-notice", "error", h);
        updateDirty();
    }
    function resolveDetail(api, choice) {
        var cur = state.cur;
        if (!cur || !cur.conflicts || !cur.conflicts[api] || state.saving) return;
        if (choice === "crm") setInputValue(api, cur.conflicts[api].crm);
        delete cur.conflicts[api];
        if (Object.keys(cur.conflicts).length) { showDetailConflicts(); return; }
        cur.conflicts = null;
        setNotice("detail-notice", "", "");
        updateDirty();
        // 選び終えたら送り直す（最新と改めて比べる。さらに変わっていればもう一度選んでもらう）
        if (Object.keys(changedFields()).length) save();
        else setNotice("detail-notice", "ok", "CRM の値にしました。");
    }

    async function save() {
        var cur = state.cur;
        if (!cur) return;
        if (cur.conflicts && Object.keys(cur.conflicts).length) { showDetailConflicts(); return; }
        var diff = changedFields(), apis = Object.keys(diff);
        if (!apis.length) { updateDirty(); return; }
        var empty = apis.map(fieldOf).filter(function (f) { return f.required && String(diff[f.api] == null ? "" : diff[f.api]).trim() === ""; });
        if (empty.length) { setNotice("detail-notice", "warn", esc(empty[0].label) + "は空にできません。"); return; }
        var editor = "";
        if (editorReady()) {
            editor = String($("editor-input").value || "").trim();
            if (!editor) { setNotice("detail-notice", "warn", "「入れた方」を選ぶか入れてください。"); $("editor-input").focus(); return; }
        }
        setBusy(true);
        setNotice("detail-notice", "", "");
        var data, apisSent, refreshed = [];
        try {
            // 1. 送る前に読み直し、値で比べる（Modified_Time はワークフローなどでも進むので見ない）。
            //    今回送る項目そのものが開いた後に他で変わっていれば送らない。ほかの項目だけなら基準を最新にして送る
            var fresh = await getOne(CFG.module, cur.id);
            if (state.cur !== cur) { setBusy(false); return; }
            var changed = changedFields2(fresh, cur.base);
            var clash = changed.filter(function (f) { return apis.indexOf(f.api) !== -1; });
            if (clash.length) {
                // 送らずに、止まった項目ごとに選んでもらう。基準は最新にし、入れていない項目の入力欄も最新にそろえる
                // （止まっていない自分の入力はそのまま保つ）
                cur.conflicts = cur.conflicts || {};
                clash.forEach(function (f) { cur.conflicts[f.api] = { crm: baseValue(f, fresh), mine: diff[f.api] }; });
                cur.base = fresh;
                Object.keys(cur.values).forEach(function (api) {
                    var nv = baseValue(fieldOf(api), fresh);
                    if (!Object.prototype.hasOwnProperty.call(diff, api)) setInputValue(api, nv);
                    cur.values[api] = nv;
                });
                setBusy(false);
                showDetailConflicts();
                return;
            }
            if (changed.length) {
                refreshed = inputLabels(changed);
                cur.base = fresh;
            }
            // 2. 変えた項目だけを送る
            data = { id: cur.id };
            apisSent = apis;
            apis.forEach(function (api) { data[api] = toSend(api, diff[api]); });
            if (editorReady()) data[CFG.editorField] = editor;
            if (editedAtReady()) data[CFG.editedAtField] = nowIso();
            var res = await ZOHO.CRM.API.updateRecord({ Entity: CFG.module, APIData: data, Trigger: CFG.trigger });
            var r0 = res && res.data && res.data[0];
            if (!r0 || String(r0.code || "").toUpperCase() !== "SUCCESS") throw (r0 || res || "保存の応答がありませんでした");
        } catch (e) {
            if (state.cur !== cur) { setBusy(false); return; }
            setNotice("detail-notice", "error", "保存できませんでした（" + esc(errText(e)) + "）。入れた内容は画面に残っています。もう一度保存してください。");
            setBusy(false);
            return;
        }
        // ここから先は CRM に入った後。読み戻しが失敗しても「保存できませんでした」とは言わない
        state.listStale = true;
        state.openCache = null;   // ダッシュボードが使い回す未納車の行は古くなる（v=20261214a）
        var back;
        try {
            back = await getOne(CFG.module, cur.id);
        } catch (e2) {
            if (state.cur !== cur) { setBusy(false); return; }
            // 画面の基準を送った値に差し替える（このまま続けて入れても、送った項目が「変更あり」に戻らない）。
            // 競合は値で見るので、続けて保存してよい
            var nb = JSON.parse(JSON.stringify(cur.base));
            apisSent.forEach(function (api) {
                var sv = data[api];
                // 参照は { id } で送るので、名前は探したときの商談名で足す（v=20261214c）
                if (sv && typeof sv === "object" && sv.id) sv = { id: sv.id, name: (cur.lookupNames && cur.lookupNames[sv.id]) || "" };
                nb[api] = sv;
            });
            cur.base = nb;
            setBusy(false);
            renderDetail();
            setNotice("detail-notice", "warn", "保存しました（" + apisSent.length + " 項目）。ただし、保存後の内容を読み戻せませんでした（" + esc(errText(e2)) +
                "）。画面は送った値で表示しています。" +
                "<br><button type='button' class='btn-sub' id='reload-btn'>最新を読み込み直す</button>");
            return;
        }
        if (state.cur !== cur) { setBusy(false); return; }
        // 3. 読み戻して画面に出す
        var diffs = [];
        apisSent.forEach(function (api) { if (!sameValue(api, data[api], back)) diffs.push(labelOf(api)); });
        cur.base = back;
        setBusy(false);
        renderDetail();
        var also = refreshed.length ? "<br>開いた後にほかで変わっていた項目（" + esc(refreshed.join("・")) + "）は、最新を表示しています。" : "";
        if (diffs.length) {
            setNotice("detail-notice", "warn", "保存しましたが、次の項目は入れた値と違う値になっています（CRM の自動処理で変わった可能性があります）: " + esc(diffs.join("・")) + also);
        } else if (also) {
            setNotice("detail-notice", "warn", "保存しました（" + apisSent.length + " 項目）。" + also);
        } else {
            setNotice("detail-notice", "ok", "保存しました（" + apisSent.length + " 項目）。");
        }
    }

    // 保存中は入力・戻るを止める（成功後に画面を描き直すので、保存中の入力が黙って消えないように）
    function setBusy(on) {
        state.saving = on;
        var items = $("items");
        items.inert = on;
        if (on) items.setAttribute("inert", ""); else items.removeAttribute("inert");
        items.classList.toggle("busy", on);
        // inert が効かないブラウザ向けに、入力欄とボタンも止める
        items.querySelectorAll("input, select, button").forEach(function (el) { el.disabled = on; });
        $("editor-input").disabled = on;
        syncTaskControls();   // タスクの欄と「← 一覧」も止める
        var btn = $("save-btn");
        if (on) { btn.disabled = true; btn.textContent = "保存しています…"; }
        else updateDirty();
    }

    // 一覧へ戻る。保存していない入力があれば画面の中で確かめる（Zoho の枠の中では window.confirm が出ないことがある）
    function backToList() {
        if (state.saving || (state.cur && state.cur.taskBusy)) return;
        if (state.cur && Object.keys(changedFields()).length) {
            setNotice("detail-notice", "warn", "保存していない入力があります。一覧に戻ると、入れた内容は消えます。" +
                "<br><button type='button' class='btn-sub' id='leave-yes'>保存せずに一覧へ戻る</button> " +
                "<button type='button' class='btn-sub' id='leave-no'>この画面に残る</button>");
            window.scrollTo(0, 0);
            return;
        }
        leaveToList();
    }
    function leaveToList() {
        state.cur = null;
        $("tasks").hidden = true;
        state.viewSeq++;
        // 「開く」の前の位置・選んでいたセルに戻す（読み直すときは loadList が控えを使う）
        if (state.listStale) { loadList(); return; }
        var pos = state.listPos;
        state.listPos = null;
        show("view-list");
        renderList();
        restoreListPos(pos);
    }

    // 「入れた方」が入るのを待っていた行を送る
    function retryRowsWaitingEditor() {
        if (!String($("grid-editor").value || "").trim()) return;
        Object.keys(state.meta || {}).forEach(function (id) {
            var m = state.meta[id];
            if (m && m.status === "error" && !m.needReload && Object.keys(m.edits).length) {
                state.rows.forEach(function (r) { if (String(r.id) === String(id)) requestSave(r, 0); });
            }
        });
    }

    // ---------------------------------------------------------------- 画面の操作
    function wire() {
        $("staff-select").addEventListener("change", function () {
            commitEditing();
            state.staff = this.value;
            lsSet(storageKey("staff"), state.staff);
            // 担当を1人に絞ったら「入れた方」はその担当に固定（手で書いた名前があっても置き換える）
            var before = String($("grid-editor").value || "").trim();
            syncEditorToStaff();
            renderList();
            if (String($("grid-editor").value || "").trim() !== before) retryRowsWaitingEditor();
        });
        $("store-select").addEventListener("change", function () {
            commitEditing();
            state.store = this.value;
            lsSet(storageKey("store"), state.store);
            renderList();
        });
        $("grid-editor").addEventListener("change", retryRowsWaitingEditor);
        // ページの切り替え（v=20261214a）。表示中のタブをもう一度押しても何もしない（読み直しは「読み直す」で）
        $("page-tabs").addEventListener("click", function (ev) {
            var b = ev.target.closest ? ev.target.closest(".tab") : null;
            if (!b) return;
            var pg = b.getAttribute("data-page");
            if (pg === state.page && !(pg === "open" && state.quick)) return;
            switchPage(pg);
        });
        // 納車済み一覧の月。未保存の入力があれば先に確かめる（やめたら選択を元に戻す）
        $("month-select").addEventListener("change", function () {
            var v = this.value;
            this.value = state.doneMonth;
            guardLeave(function () {
                state.doneMonth = v;
                $("month-select").value = v;
                loadList();
            }, "納車月を変える");
        });
        $("quick-clear").addEventListener("click", function () {
            commitEditing();
            state.quick = null;
            applyPageChrome();
            renderList();
        });
        $("dash").addEventListener("click", function (ev) {
            var b = ev.target.closest ? ev.target.closest("[data-nav]") : null;
            if (b) dashNav(b.getAttribute("data-nav"));
        });
        // 「読み直す」はダッシュボードでも未納車を使い回さずに読む
        $("reload-list").addEventListener("click", function () { guardLeave(function () { loadList(true); }, "一覧を読み直す"); });
        $("list").addEventListener("click", function (ev) {
            var b = ev.target.closest ? ev.target.closest(".car") : null;
            if (b) openCar(b.getAttribute("data-id"));
        });
        $("list").addEventListener("mousedown", onGridMouseDown);
        $("list").addEventListener("keydown", onGridKey);
        $("list-notice").addEventListener("click", function (ev) {
            var id = ev.target && ev.target.id;
            if (id === "leave-save") { setNotice("list-notice", "", ""); state.pendingLeave = null; flushAll(); }
            else if (id === "leave-discard") {
                Object.keys(state.meta || {}).forEach(function (k) { if (state.meta[k]) clearTimeout(state.meta[k].timer); });
                state.meta = {};
                setNotice("list-notice", "", "");
                var act = state.pendingLeave; state.pendingLeave = null;
                if (act) act();
            } else if (id === "leave-cancel") { setNotice("list-notice", "", ""); state.pendingLeave = null; }
        });
        var rt = null;
        window.addEventListener("resize", function () {
            clearTimeout(rt);
            rt = setTimeout(function () {
                if ($("view-list").hidden || !state.rows || state.page === "dash") return;
                if (isWide() !== state.gridMode) { commitEditing(); flushAll(); renderList(); }
                else if (state.gridMode) placeSticky();
            }, 200);
        });
        window.addEventListener("beforeunload", function (e) {
            if (hasUnsaved()) { e.preventDefault(); e.returnValue = ""; }
        });
        $("back-btn").addEventListener("click", backToList);
        $("save-btn").addEventListener("click", save);
        $("items").addEventListener("click", function (ev) {
            var t = ev.target;
            if (t.classList.contains("pill")) {
                var wasOn = t.classList.contains("on");
                t.parentNode.querySelectorAll(".pill").forEach(function (p) { p.classList.remove("on"); });
                if (!wasOn) t.classList.add("on"); // もう一度押すと未選択に戻る
                updateDirty();
            } else if (t.classList.contains("clear")) {
                var inp = t.parentNode.querySelector("input[type=date]");
                if (inp) inp.value = "";
                updateDirty();
            } else {
                // 参照を選ぶ（v=20261214c）。候補のボタンは中の文字を押しても拾えるように closest で見る
                var lb = t.closest ? t.closest("[data-lk-open],[data-lk-clear],[data-lk-go],[data-lk-close],[data-lk-choose]") : null;
                if (!lb || state.saving) return;
                if (lb.hasAttribute("data-lk-open")) openLookupPick(lb.getAttribute("data-lk-open"));
                else if (lb.hasAttribute("data-lk-clear")) { var ca = lb.getAttribute("data-lk-clear"); closeLookupPick(ca); setLookup(ca, ""); }
                else if (lb.hasAttribute("data-lk-go")) searchLookup(lb.getAttribute("data-lk-go"));
                else if (lb.hasAttribute("data-lk-close")) closeLookupPick(lb.getAttribute("data-lk-close"));
                else if (lb.hasAttribute("data-lk-choose")) { var ch = lb.getAttribute("data-lk-choose"); setLookup(ch, lb.getAttribute("data-id")); closeLookupPick(ch); }
            }
        });
        // 商談を探す欄で Enter を押したら探す（変換の確定の Enter では探さない）
        $("items").addEventListener("keydown", function (ev) {
            var t = ev.target;
            if (!t || !t.hasAttribute || !t.hasAttribute("data-lk-q")) return;
            if (ev.key === "Enter" && !ev.isComposing && ev.keyCode !== 229) { ev.preventDefault(); searchLookup(t.getAttribute("data-lk-q")); }
        });
        // タスク
        $("task-add").addEventListener("click", addTask);
        $("task-subject").addEventListener("keydown", function (ev) { if (ev.key === "Enter" && !ev.isComposing && ev.keyCode !== 229) { ev.preventDefault(); addTask(); } });
        $("task-who").addEventListener("input", function () { if (state.cur) state.cur.whoTouched = true; });
        // 「誰の分」は、自分で書き換えるまで「入れた方」に合わせる
        $("editor-input").addEventListener("input", function () {
            if (state.cur && !state.cur.whoTouched) $("task-who").value = String(this.value || "").trim();
        });
        $("tasks").addEventListener("click", function (ev) {
            var t = ev.target;
            if (!t || !t.classList) return;
            if (t.classList.contains("task-done-btn")) completeTask(t.getAttribute("data-task"));
            else if (t.id === "task-reload" && state.cur && !state.cur.taskBusy) { state.cur.tasksErr = ""; renderTasks(); loadTasks(false); }
        });
        $("items").addEventListener("input", updateDirty);
        $("items").addEventListener("change", updateDirty);
        $("detail-notice").addEventListener("click", function (ev) {
            var id = ev.target && ev.target.id;
            // タスクを送っている間・車を保存している間は、開き直し・戻るをしない（送り終えてから）
            var busy = state.saving || !!(state.cur && state.cur.taskBusy);
            if (id === "reload-btn" && state.cur && !busy) openCar(state.cur.id);
            else if (id === "leave-yes") { if (!busy) leaveToList(); }
            else if (ev.target && ev.target.classList && ev.target.classList.contains("rs-d")) resolveDetail(ev.target.getAttribute("data-api"), ev.target.getAttribute("data-rs"));
            else if (id === "leave-no") showDetailConflicts(); // 選び直しの途中なら選択を出し直す（無ければ消える）
        });
    }

    document.addEventListener("DOMContentLoaded", function () {
        try {
            if (!CFG) { fatal("設定を読めませんでした", "js/config.js が読み込めていません。"); return; }
            wire();
            boot();
        } catch (e) {
            fatal("画面を開けませんでした", errText(e));
        }
    });
})();
