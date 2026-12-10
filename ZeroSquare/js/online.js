/**
 * online.js – "Play with a friend": 1v1 room-code races against the ZeroSquare server.
 *
 * The same server and room codes as the ZeroSquare Android app, so web and app players
 * can race each other. Flow: create a room (rule + size) or join one with a code →
 * both press Ready → 3-2-1 → both solve the same board → the first to sort it and
 * send 0 home wins. Rematch or leave at the end.
 *
 * Talks REST for create/join and STOMP over a plain WebSocket for the race
 * (a small built-in STOMP client, no library).
 */
const Online = (() =>
{
    "use strict";

    /* ── Server ── */
    const SERVER = (() =>
    {
        const q = new URLSearchParams(location.search).get("server");
        if (q && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(q)) return q; // tests only
        if (location.hostname === "localhost" || location.hostname === "127.0.0.1") return "http://localhost:8081";
        return "https://zerosquare.onrender.com";
    })();

    const RULES = { 1: "free", 2: "near", 3: "strict" };
    const CODE_RE = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/;

    /* ── State ── */
    let room = null;        // last RoomView from the server
    let me = null;          // { code, token, seat, nickname }
    let ws = null;
    let wsOpen = false;     // STOMP CONNECTED
    let synced = false;     // got a RESYNC after the last hello
    let helloTimer = null, heartTimer = null, reconnectTimer = null, wakeTimer = null;
    let reconnectDelay = 1000;
    let leaving = false;
    let clockOffset = 0;    // serverTime - localTime
    let board = null, moves = 0;
    let timerRAF = null;
    let rivalLine = "";
    let lastRivalName = "";  // kept after the rival leaves, for the result text
    let busy = false;
    let gen = 0;            // bumped when the player leaves the online view: late replies are dropped
    let sentHome = false;   // this player sent 0 home: wait for the result, ignore further taps

    /* ── DOM ── */
    const $ = (id) => document.getElementById(id);

    /* ══════════════════════════════════════════
     *  Views
     * ══════════════════════════════════════════ */

    function show()
    {
        document.getElementById("view-home").classList.add("hidden");
        document.getElementById("view-game").classList.add("hidden");
        $("view-online").classList.remove("hidden");
        wireOnce();
        if (me) { render(); return; } // already in a room (e.g. came back from a hash change)
        showPanel("online-start");
        setStatus("online-start-status", "");
    }

    /** Called by the router when another view is shown. */
    function hide()
    {
        $("view-online").classList.add("hidden");
        gen++;
        if (me) leaveRoom(true);
    }

    function showPanel(id)
    {
        for (const p of ["online-start", "online-room", "online-race", "online-result"])
        {
            $(p).classList.toggle("hidden", p !== id);
        }
    }

    function setStatus(id, text, isError)
    {
        const el = $(id);
        el.textContent = text;
        el.classList.toggle("online-error", !!isError);
    }

    let wired = false;
    function wireOnce()
    {
        if (wired) return;
        wired = true;
        $("btn-online-back").addEventListener("click", onBack);
        $("btn-create").addEventListener("click", onCreate);
        $("btn-join").addEventListener("click", onJoin);
        $("join-code").addEventListener("input", (e) =>
        {
            const v = e.target.value.toUpperCase().replace(/[^0-9A-Z]/g, "").slice(0, 6);
            if (v !== e.target.value) e.target.value = v;
        });
        $("join-code").addEventListener("keydown", (e) => { if (e.key === "Enter") onJoin(); });
        $("btn-copy-code").addEventListener("click", onCopy);
        $("btn-ready").addEventListener("click", () => { send("ready"); $("btn-ready").disabled = true; });
        $("btn-rematch").addEventListener("click", () => { send("rematch"); $("btn-rematch").disabled = true; });
        $("btn-online-leave").addEventListener("click", () => { leaveRoom(true); showPanel("online-start"); });
        window.addEventListener("pagehide", () => { if (me) sendLeaveNow(); });
    }

    function onBack()
    {
        if (room && (room.phase === "RACING" || room.phase === "COUNTDOWN") && !confirm("Leave the race? Your rival wins."))
        {
            return;
        }
        Router.navigate("/");
    }

    /* ══════════════════════════════════════════
     *  REST: create / join
     * ══════════════════════════════════════════ */

    async function rest(path, body)
    {
        const ctrl = new AbortController();
        const timeout = setTimeout(() => ctrl.abort(), 90000); // a sleeping free server needs up to a minute
        try
        {
            const r = await fetch(SERVER + path, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: body === undefined ? "" : JSON.stringify(body),
                signal: ctrl.signal,
            });
            let data = null;
            try { data = await r.json(); } catch (e) { /* not JSON */ }
            return { ok: r.ok, status: r.status, data };
        }
        finally { clearTimeout(timeout); }
    }

    function errorText(res)
    {
        const code = res && res.data && res.data.error;
        switch (code)
        {
            case "ROOM_NOT_FOUND": return "No room with that code. Check the code and try again.";
            case "ROOM_FULL": return "That room already has two players.";
            case "SERVER_BUSY": return "The server is busy right now. Try again in a minute.";
            case "TOO_MANY_REQUESTS": return "Too many tries. Wait a moment and try again.";
            case "BAD_GRID":
            case "BAD_LEVEL": return "That race setup is not available.";
            default: return "Something went wrong on the server. Try again.";
        }
    }

    async function withServer(action)
    {
        if (busy) return;
        busy = true;
        setButtonsBusy(true);
        setStatus("online-start-status", "Connecting…");
        clearTimeout(wakeTimer);
        wakeTimer = setTimeout(() =>
            setStatus("online-start-status", "Waking up the game server. This can take up to a minute…"), 4000);
        try
        {
            const myGen = gen;
            const res = await action();
            if (myGen !== gen) return; // the player left the page meanwhile; an unclaimed seat expires on the server
            if (!res.ok || !res.data || !res.data.code)
            {
                setStatus("online-start-status", errorText(res), true);
                return;
            }
            enterRoom(res.data);
        }
        catch (e)
        {
            setStatus("online-start-status", "Can't reach the game server. Check your connection and try again.", true);
        }
        finally
        {
            clearTimeout(wakeTimer);
            busy = false;
            setButtonsBusy(false);
        }
    }

    function setButtonsBusy(b)
    {
        $("btn-create").disabled = b;
        $("btn-join").disabled = b;
    }

    function onCreate()
    {
        const levelId = Number($("online-rule").value);
        const gridSize = Number($("online-size").value);
        withServer(() => rest("/api/zerosquare/rooms", { levelId, gridSize }));
    }

    function onJoin()
    {
        const code = $("join-code").value.trim().toUpperCase();
        if (!CODE_RE.test(code))
        {
            setStatus("online-start-status", "Room codes have 6 letters and digits.", true);
            $("join-code").focus();
            return;
        }
        withServer(() => rest(`/api/zerosquare/rooms/${code}/join`));
    }

    /* ══════════════════════════════════════════
     *  Room
     * ══════════════════════════════════════════ */

    function enterRoom(joined)
    {
        me = { code: joined.code, token: joined.token, seat: joined.seat, nickname: joined.nickname };
        room = joined.room;
        leaving = false;
        board = null;
        rivalLine = "";
        lastRivalName = "";
        reconnectDelay = 1000;
        render();
        connect();
    }

    function leaveRoom(sayGoodbye)
    {
        leaving = true;
        stopRaceTimer();
        if (sayGoodbye && wsOpen)
        {
            // Give the leave a moment to be handled before the socket closes: a disconnect that
            // arrives first would keep the seat for the reconnect grace time instead.
            send("leave");
            const s = ws;
            ws = null;
            wsOpen = false;
            stopTimers();
            clearTimeout(reconnectTimer);
            setTimeout(() => { try { s.close(); } catch (e) { /* already closed */ } }, 400);
        }
        else
        {
            closeSocket();
        }
        me = null;
        room = null;
        board = null;
    }

    function sendLeaveNow()
    {
        if (wsOpen) send("leave");
    }

    function mySeat() { return room && me ? room.seats.find((s) => s.seat === me.seat) : null; }
    function rivalSeat() { return room && me ? room.seats.find((s) => s.seat !== me.seat) : null; }

    function rivalName()
    {
        const r = rivalSeat();
        if (r && r.present && r.nickname) lastRivalName = r.nickname;
        return lastRivalName || "Your rival";
    }

    function ruleOf(levelId) { return RULES[levelId] || "free"; }

    function setupText()
    {
        return `${Levels.ruleLabel(ruleOf(room.levelId))} · ${room.gridSize}×${room.gridSize}`;
    }

    /** Draw the right panel for the room's phase. */
    function render()
    {
        if (!room || !me) return;
        const phase = room.phase;
        if (phase === "COUNTDOWN" || phase === "RACING")
        {
            showPanel("online-race");
            renderRace();
            return;
        }
        if (phase === "FINISHED")
        {
            showPanel("online-result");
            renderResult();
            return;
        }
        showPanel("online-room");
        $("room-code").textContent = me.code;
        $("room-setup").textContent = setupText();
        $("you-name").textContent = me.nickname;
        const rival = rivalSeat();
        const rivalHere = rival && rival.present;
        $("rival-name").textContent = rivalHere ? rival.nickname : "—";
        const mine = mySeat();
        let status;
        if (!wsOpen) status = "Connecting…";
        else if (!rivalHere) status = "Share the code with a friend. Waiting for them to join…";
        else if (!rival.connected) status = "Your friend lost the connection. Waiting for them…";
        else if (mine && mine.ready && !rival.ready) status = "You're ready. Waiting for your friend…";
        else if (mine && !mine.ready && rival.ready) status = "Your friend is ready. Press Ready to start!";
        else status = "Both here. Press Ready to start!";
        $("room-status").textContent = status;
        $("btn-ready").disabled = !wsOpen || !rivalHere || !rival.connected || !!(mine && mine.ready);
    }

    /* ══════════════════════════════════════════
     *  Race
     * ══════════════════════════════════════════ */

    function serverNow() { return Date.now() + clockOffset; }

    function cfg()
    {
        return { cols: room.gridSize, rows: room.gridSize, rule: ruleOf(room.levelId) };
    }

    function renderRace()
    {
        $("race-setup").textContent = setupText();
        $("race-rival").textContent = wsOpen ? (rivalLine || `${rivalName()}: 0 moves`) : "Connection lost. Reconnecting…";
        buildBoard();
        renderBoard();
        startRaceTimer();
    }

    function buildBoard()
    {
        const container = $("race-board");
        const n = room.gridSize;
        const existing = container.querySelector("table");
        if (existing && existing.dataset.size === String(n)) return;
        container.innerHTML = "";
        const table = document.createElement("table");
        table.classList.add("board");
        table.dataset.size = String(n);
        for (let r = 0; r < n; r++)
        {
            const tr = document.createElement("tr");
            for (let c = 0; c < n; c++)
            {
                const idx = r * n + c;
                const td = document.createElement("td");
                td.dataset.index = idx;
                const btn = document.createElement("button");
                btn.type = "button";
                btn.classList.add("cell");
                btn.addEventListener("click", () => onTap(idx));
                td.appendChild(btn);
                tr.appendChild(td);
            }
            table.appendChild(tr);
        }
        container.appendChild(table);
    }

    function renderBoard(changed)
    {
        const table = $("race-board").querySelector("table");
        if (!table || !board) return;
        const n = room.gridSize;
        const waiting = room.phase === "COUNTDOWN" && serverNow() < room.startAt;
        table.classList.toggle("board-waiting", waiting);
        table.querySelectorAll("td").forEach((td) =>
        {
            const idx = Number(td.dataset.index);
            const btn = td.firstElementChild;
            btn.textContent = waiting ? "" : board[idx];
            btn.disabled = waiting;
            btn.setAttribute("aria-label", waiting ? "hidden until the start"
                : `${board[idx] === 0 ? "0, the key" : board[idx]}, row ${Math.floor(idx / n) + 1}, column ${(idx % n) + 1}`);
            td.classList.toggle("zero-cell", !waiting && board[idx] === 0);
            if (changed && changed.includes(idx))
            {
                td.classList.remove("cell-flash");
                void td.offsetWidth;
                td.classList.add("cell-flash");
            }
        });
    }

    function onTap(idx)
    {
        if (!room || room.phase === "FINISHED" || !board || sentHome) return;
        if (serverNow() < room.startAt) return;
        if (!wsOpen)
        {
            toast("Reconnecting…");
            return;
        }
        const zero = board.indexOf(0);
        if (idx === zero) return;
        if (!Rules.isMoveAllowed(idx, board, cfg()))
        {
            toast("Tap a number next to 0!");
            return;
        }
        board[zero] = board[idx];
        board[idx] = 0;
        moves++;
        renderBoard([idx, zero]);
        send("move", { index: idx, seq: moves });
        if (idx === 0) sentHome = true;
    }

    function startRaceTimer()
    {
        if (timerRAF) return;
        const tick = () =>
        {
            if (!room || (room.phase !== "COUNTDOWN" && room.phase !== "RACING"))
            {
                timerRAF = null;
                return;
            }
            const left = room.startAt - serverNow();
            if (left > 0)
            {
                $("race-countdown").textContent = String(Math.ceil(left / 1000));
                $("race-countdown").classList.remove("hidden");
                $("race-timer").textContent = formatMs(0);
            }
            else
            {
                if (!$("race-countdown").classList.contains("hidden"))
                {
                    $("race-countdown").classList.add("hidden");
                    renderBoard();
                }
                $("race-timer").textContent = formatMs(-left);
            }
            timerRAF = requestAnimationFrame(tick);
        };
        timerRAF = requestAnimationFrame(tick);
    }

    function stopRaceTimer()
    {
        if (timerRAF) cancelAnimationFrame(timerRAF);
        timerRAF = null;
    }

    /* ══════════════════════════════════════════
     *  Result
     * ══════════════════════════════════════════ */

    function renderResult()
    {
        stopRaceTimer();
        const res = room.result;
        const box = $("online-result-box");
        const rival = rivalSeat();
        const rName = rivalName();
        if (!res)
        {
            box.className = "result-container";
            $("result-title").textContent = "Race over";
            $("result-text").textContent = "";
            $("result-time").textContent = "";
            $("result-time").classList.add("hidden");
        }
        else
        {
            const won = res.winnerSeat === me.seat;
            box.className = "result-container " + (won ? "win" : "lose");
            $("result-title").textContent = won ? "You won!" : `${rName} won`;
            $("result-title").style.color = won ? "green" : "red";
            let text;
            switch (res.reason)
            {
                case "SOLVED": text = won ? "You sorted the board first." : `${rName} sorted the board first.`; break;
                case "RIVAL_CORNER_UNSORTED": text = won ? `${rName} sent 0 home before the board was sorted.`
                    : "You sent 0 home before the board was sorted."; break;
                case "RIVAL_LEFT": text = won ? `${rName} left the race.` : "You left the race."; break;
                case "RIVAL_TIMEOUT": text = won ? `${rName} lost the connection.` : "You lost the connection."; break;
                default: text = "";
            }
            $("result-text").textContent = text;
            const timed = res.reason === "SOLVED" && res.winnerTimeMs > 0;
            $("result-time").textContent = timed ? (won ? "Your time: " : `${rName}'s time: `) + formatMs(res.winnerTimeMs) : "";
            $("result-time").classList.toggle("hidden", !timed);
        }

        const mine = mySeat();
        const rivalHere = rival && rival.present;
        const rematchBtn = $("btn-rematch");
        rematchBtn.classList.toggle("hidden", !rivalHere);
        rematchBtn.disabled = !wsOpen || !!(mine && mine.wantsRematch) || !(rival && rival.connected);
        let status = "";
        if (!rivalHere) status = `${rName} left the room.`;
        else if (mine && mine.wantsRematch) status = "Waiting for your rival to accept the rematch…";
        else if (rival.wantsRematch) status = `${rName} wants a rematch!`;
        $("result-status").textContent = status;
    }

    /* ══════════════════════════════════════════
     *  STOMP over WebSocket (minimal client)
     * ══════════════════════════════════════════ */

    function frame(cmd, headers, body)
    {
        return cmd + "\n" + Object.entries(headers).map(([k, v]) => `${k}:${v}`).join("\n") + "\n\n" + (body || "") + "\0";
    }

    function connect()
    {
        closeSocket();
        synced = false;
        const url = SERVER.replace(/^http/, "ws") + "/ws-native";
        let sock;
        try { sock = new WebSocket(url); }
        catch (e) { scheduleReconnect(); return; }
        ws = sock;
        sock.onopen = () =>
        {
            sock.send(frame("CONNECT", { "accept-version": "1.2", host: location.hostname || "localhost", "heart-beat": "10000,10000" }));
        };
        sock.onmessage = (ev) => onFrames(sock, String(ev.data));
        sock.onclose = () =>
        {
            if (ws !== sock) return;
            wsOpen = false;
            ws = null;
            stopTimers();
            if (!leaving && me)
            {
                render();
                scheduleReconnect();
            }
        };
        sock.onerror = () => { /* onclose follows */ };
    }

    function scheduleReconnect()
    {
        clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(() => { if (me && !leaving) connect(); }, reconnectDelay);
        reconnectDelay = Math.min(reconnectDelay * 2, 8000);
    }

    function closeSocket()
    {
        stopTimers();
        clearTimeout(reconnectTimer);
        if (ws)
        {
            const s = ws;
            ws = null;
            wsOpen = false;
            try { s.close(); } catch (e) { /* already closed */ }
        }
    }

    function stopTimers()
    {
        clearInterval(helloTimer);
        clearInterval(heartTimer);
        helloTimer = heartTimer = null;
    }

    function onFrames(sock, data)
    {
        if (ws !== sock) return;
        for (const raw of data.split("\0"))
        {
            const f = raw.replace(/^[\r\n]+/, "");
            if (!f) continue;
            const split = f.indexOf("\n\n");
            const head = split < 0 ? f : f.slice(0, split);
            const body = split < 0 ? "" : f.slice(split + 2);
            const cmd = head.split("\n")[0];
            if (cmd === "CONNECTED") onConnected(sock);
            else if (cmd === "MESSAGE")
            {
                let msg = null;
                try { msg = JSON.parse(body); } catch (e) { continue; }
                onMessage(msg);
            }
            else if (cmd === "ERROR")
            {
                // The server closes the socket after an ERROR frame; onclose reconnects.
            }
        }
    }

    function onConnected(sock)
    {
        wsOpen = true;
        reconnectDelay = 1000;
        sock.send(frame("SUBSCRIBE", { id: "s1", destination: "/topic/zerosquare/" + me.code }));
        sock.send(frame("SUBSCRIBE", { id: "s2", destination: "/user/queue/zerosquare" }));
        const hello = () => send("hello", { code: me.code, token: me.token });
        hello();
        send("ping", { clientTime: Date.now() });
        // The server's rate limiter may drop the first hello: ask again until a RESYNC comes
        helloTimer = setInterval(() => { if (synced) { clearInterval(helloTimer); helloTimer = null; } else hello(); }, 2000);
        heartTimer = setInterval(() => { if (ws === sock && sock.readyState === 1) sock.send("\n"); }, 10000);
        render();
    }

    function send(what, obj)
    {
        if (!ws || !wsOpen || ws.readyState !== 1) return;
        ws.send(frame("SEND", { destination: "/app/zerosquare." + what, "content-type": "application/json" }, JSON.stringify(obj || {})));
    }

    function onMessage(m)
    {
        if (!me) return;
        switch (m.type)
        {
            case "PONG":
                clockOffset = m.serverTime - (m.clientTime + Date.now()) / 2;
                return;
            case "PROGRESS":
                if (m.seat !== me.seat)
                {
                    const name = rivalName();
                    const total = room ? room.gridSize * room.gridSize : 0;
                    rivalLine = `${name}: ${m.moves} moves · ${m.tilesInPlace} of ${total} in place`;
                    $("race-rival").textContent = rivalLine;
                }
                return;
            case "RESYNC":
                synced = true;
                room = m.room;
                if (room.phase === "COUNTDOWN" || room.phase === "RACING")
                {
                    board = m.board.slice();
                    moves = m.moves;
                    sentHome = false;
                }
                render();
                return;
            case "COUNTDOWN":
                room = m.room;
                board = m.board.slice();
                moves = 0;
                sentHome = false;
                rivalLine = "";
                send("ping", { clientTime: Date.now() });
                render();
                return;
            case "ROOM_STATE":
            case "FINISHED":
                room = m.room;
                render();
                return;
            case "ROOM_CLOSED":
                leaveRoom(false);
                showPanel("online-start");
                setStatus("online-start-status", "The room was closed. Create or join a new one.", true);
                return;
            case "REJECTED":
                if (m.code === "INVALID_TOKEN" || m.code === "NOT_IN_ROOM" || m.code === "ROOM_NOT_FOUND")
                {
                    leaveRoom(false);
                    showPanel("online-start");
                    setStatus("online-start-status", "This room is no longer available. Create or join a new one.", true);
                }
                // ILLEGAL_MOVE / OUT_OF_SYNC: the server sends a RESYNC right after
                return;
            default:
                return;
        }
    }

    /* ══════════════════════════════════════════
     *  Helpers
     * ══════════════════════════════════════════ */

    function formatMs(ms)
    {
        ms = Math.max(0, ms);
        const cs = Math.floor((ms % 1000) / 10);
        const ss = Math.floor(ms / 1000) % 60;
        const mm = Math.floor(ms / 60000);
        return String(mm).padStart(2, "0") + ":" + String(ss).padStart(2, "0") + ":" + String(cs).padStart(2, "0");
    }

    async function onCopy()
    {
        if (!me) return;
        try
        {
            await navigator.clipboard.writeText(me.code);
            toast("Code copied");
        }
        catch (e)
        {
            toast("Copy didn't work. The code is " + me.code);
        }
    }

    let toastTimer = null;
    function toast(msg)
    {
        const t = $("online-toast");
        t.textContent = msg;
        t.classList.add("show");
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => t.classList.remove("show"), 1500);
    }

    return { show, hide, formatMs };
})();
