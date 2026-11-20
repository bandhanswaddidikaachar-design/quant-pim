/**
 * QuantPIM — Flagship Luxury Industrial Obsidian UI
 * Unites:
 *  1. Truecaller-Killer Live AI Call Screener + 1-Tap LiveKit SIP User Takeover
 *  2. Sovereign Contacts (CardDAV vCard 4.0 + VIP Direct-Ring + SHA-256 Caller-ID Shield)
 *  3. QuantCalendar (RFC 5545 + QuantMeet LiveKit Conference Links + .ics Export)
 *
 * Zero hardcoded mock arrays — 100% live REST API wiring.
 */

export function renderQuantPimHtml(): string {
  return `<!DOCTYPE html>
<html lang="en" class="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="theme-color" content="#090A0E" />
  <title>QuantContacts &amp; Calendar — AI Call Screener</title>
  <style>
    :root {
      --bg-canvas: #090A0E;
      --bg-panel: #111318;
      --bg-elevated: #161922;
      --border: #1C1F26;
      --border-strong: #2A2F3D;
      --accent: #FF7A00;
      --accent-dim: rgba(255, 122, 0, 0.14);
      --text-primary: #F3F4F6;
      --text-secondary: #9CA3AF;
      --text-muted: #6B7280;
      --green: #10B981;
      --amber: #F59E0B;
      --red: #EF4444;
      --font-sans: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }

    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      min-height: 100%;
      max-width: 100vw;
      overflow-x: hidden;
      background: var(--bg-canvas);
      color: var(--text-primary);
      font-family: var(--font-sans);
      font-size: 13px;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }
    button, input, select, textarea { font-family: inherit; color: inherit; }

    .topbar {
      position: sticky;
      top: 0;
      z-index: 40;
      height: 52px;
      padding: 0 14px;
      background: rgba(17, 19, 24, 0.95);
      backdrop-filter: blur(12px);
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }

    .brand { display: flex; align-items: center; gap: 9px; text-decoration: none; color: inherit; flex-shrink: 0; }
    .brand-mark {
      width: 28px; height: 28px; border-radius: 7px;
      background: linear-gradient(135deg, #FF7A00 0%, #C45300 100%);
      color: #090A0E; font-weight: 800; display: grid; place-items: center;
    }
    .brand-name { font-weight: 700; font-size: 13.5px; white-space: nowrap; }

    .tabs { display: flex; gap: 4px; overflow-x: auto; scrollbar-width: none; min-width: 0; }
    .tabs::-webkit-scrollbar { display: none; }
    .tab-btn {
      height: 32px; padding: 0 11px; border-radius: 6px; border: 1px solid transparent;
      background: transparent; color: var(--text-secondary); font-size: 12px; font-weight: 600;
      cursor: pointer; white-space: nowrap;
    }
    .tab-btn.active { background: var(--bg-elevated); color: var(--text-primary); border-color: var(--accent); }

    .shell {
      max-width: 1380px;
      margin: 0 auto;
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }

    .grid-2 {
      display: grid;
      grid-template-columns: minmax(310px, 420px) minmax(0, 1fr);
      gap: 16px;
      align-items: start;
    }
    @media (max-width: 920px) {
      .grid-2 { grid-template-columns: 1fr; }
      .brand-name { display: none; }
    }

    .card {
      background: var(--bg-panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      overflow: hidden;
      min-width: 0;
    }
    .card-head {
      padding: 11px 14px;
      border-bottom: 1px solid var(--border);
      background: rgba(22, 25, 34, 0.55);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .card-title { font-size: 13px; font-weight: 700; }
    .card-body { padding: 14px; display: flex; flex-direction: column; gap: 11px; }

    .field { display: flex; flex-direction: column; gap: 4px; }
    .field label { font-family: var(--font-mono); font-size: 10px; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.06em; }
    .input, .select {
      width: 100%; height: 34px; padding: 0 10px; border-radius: 7px;
      border: 1px solid var(--border-strong); background: var(--bg-canvas); color: var(--text-primary); font-size: 12.5px; outline: none;
    }
    .input:focus, .select:focus { border-color: var(--accent); }

    .btn {
      height: 33px; padding: 0 12px; border-radius: 7px; border: 1px solid var(--border-strong);
      background: var(--bg-elevated); color: var(--text-primary); font-size: 12px; font-weight: 600;
      cursor: pointer; display: inline-flex; align-items: center; justify-content: center; gap: 6px; white-space: nowrap; text-decoration: none;
    }
    .btn:hover { border-color: var(--accent); }
    .btn.primary { background: var(--accent); color: #090A0E; border-color: var(--accent); font-weight: 700; }
    .btn.takeover { background: var(--green); color: #05160E; border-color: var(--green); font-weight: 800; }
    .btn.danger { border-color: rgba(239, 68, 68, 0.55); background: rgba(239, 68, 68, 0.14); color: #FCA5A5; }

    .badge {
      font-family: var(--font-mono); font-size: 10px; padding: 2px 7px; border-radius: 4px;
      border: 1px solid var(--border-strong); text-transform: uppercase; display: inline-block;
    }
    .badge.green { color: #34D399; border-color: rgba(16, 185, 129, 0.4); background: rgba(16, 185, 129, 0.12); }
    .badge.orange { color: #FFA34D; border-color: rgba(255, 122, 0, 0.45); background: var(--accent-dim); }
    .badge.red { color: #F87171; border-color: rgba(239, 68, 68, 0.5); background: rgba(239, 68, 68, 0.14); }

    .item-row {
      background: var(--bg-canvas); border: 1px solid var(--border); border-radius: 8px;
      padding: 11px 12px; display: flex; flex-direction: column; gap: 6px; cursor: pointer;
    }
    .item-row.selected { border-color: var(--accent); box-shadow: inset 3px 0 0 var(--accent); }

    .transcript-box {
      background: var(--bg-canvas); border: 1px solid var(--border); border-radius: 8px;
      padding: 12px; display: flex; flex-direction: column; gap: 8px; max-height: 300px; overflow-y: auto;
    }
    .turn { padding: 8px 10px; border-radius: 7px; font-size: 12.5px; }
    .turn.QUANTY_AI { background: rgba(255, 122, 0, 0.12); border: 1px solid rgba(255, 122, 0, 0.3); }
    .turn.CALLER { background: var(--bg-elevated); border: 1px solid var(--border-strong); }
    .turn.USER { background: rgba(16, 185, 129, 0.14); border: 1px solid rgba(16, 185, 129, 0.4); }

    .view { display: none; }
    .view.active { display: block; }

    .mono { font-family: var(--font-mono); font-size: 11px; color: var(--text-muted); word-break: break-all; }
    .toast {
      position: fixed; bottom: 16px; right: 16px; z-index: 90;
      background: var(--bg-elevated); border: 1px solid var(--accent); color: var(--text-primary);
      padding: 9px 14px; border-radius: 8px; font-size: 12px; display: none;
    }
    .toast.show { display: block; }
  </style>
</head>
<body data-app="quant-pim">
  <header class="topbar">
    <a class="brand" href="http://127.0.0.1:3004">
      <div class="brand-mark">Q</div>
      <span class="brand-name">QuantContacts &amp; Calendar</span>
    </a>
    <nav class="tabs" role="tablist">
      <button class="tab-btn active" data-view="screener" type="button">AI Call Screener</button>
      <button class="tab-btn" data-view="contacts" type="button">Contacts &amp; Caller-ID</button>
      <button class="tab-btn" data-view="calendar" type="button">Calendar (CalDAV)</button>
    </nav>
    <div style="display:flex;align-items:center;gap:6px;">
      <input class="input" id="owner-input" value="founder-1" style="width:108px;height:30px;font-family:var(--font-mono);font-size:11px;" aria-label="Owner User ID" />
    </div>
  </header>

  <main class="shell">
    <!-- VIEW 1: Sovereign Live AI Call Screener -->
    <section class="view active" id="view-screener">
      <div class="grid-2">
        <div style="display:flex;flex-direction:column;gap:14px;">
          <div class="card">
            <div class="card-head">
              <span class="card-title">Incoming LiveKit SIP Call Trigger</span>
              <span class="badge orange">LIVE AI SHIELD</span>
            </div>
            <div class="card-body">
              <div class="field">
                <label for="call-from">Caller Phone (E.164)</label>
                <input class="input" id="call-from" placeholder="+919876500001" value="+919876500001" />
              </div>
              <div class="field">
                <label for="call-to">Your Quant Number</label>
                <input class="input" id="call-to" placeholder="+919900112233" value="+919900112233" />
              </div>
              <button class="btn primary" id="trigger-call-btn" type="button">Receive &amp; Screen Call with Quanty AI</button>
            </div>
          </div>

          <div class="card">
            <div class="card-head">
              <span class="card-title">Active &amp; Screened Calls</span>
              <button class="btn" id="refresh-calls-btn" type="button" style="height:26px;font-size:11px;">Refresh</button>
            </div>
            <div class="card-body" id="calls-list"></div>
          </div>
        </div>

        <div class="card">
          <div class="card-head">
            <span class="card-title">Live AI Screening Room &amp; 1-Tap Barge-In</span>
            <span class="badge green" id="call-state-badge">STANDBY</span>
          </div>
          <div class="card-body" id="call-detail">
            <div class="mono">Select or trigger an incoming call to watch Quanty AI screen the caller live over LiveKit SIP, classify intent, and hand off seamlessly with 1-tap User Takeover.</div>
          </div>
        </div>
      </div>
    </section>

    <!-- VIEW 2: Sovereign Contacts & SHA-256 Caller-ID Shield -->
    <section class="view" id="view-contacts">
      <div class="grid-2">
        <div style="display:flex;flex-direction:column;gap:14px;">
          <div class="card">
            <div class="card-head"><span class="card-title">Caller-ID Reputation Shield (SHA-256)</span></div>
            <div class="card-body">
              <div style="display:flex;gap:8px;">
                <input class="input" id="lookup-phone" placeholder="+919876500001" />
                <button class="btn primary" id="lookup-btn" type="button">Lookup</button>
              </div>
              <div id="lookup-result" class="mono">Enter any E.164 number to check reputation verdict &amp; spam score.</div>
            </div>
          </div>

          <div class="card">
            <div class="card-head"><span class="card-title">Add Sovereign Contact (vCard 4.0)</span></div>
            <div class="card-body">
              <div class="field"><label for="cnt-name">Display Name</label><input class="input" id="cnt-name" placeholder="Dr. Ananya Rao" /></div>
              <div class="field"><label for="cnt-phone">Phone (E.164)</label><input class="input" id="cnt-phone" placeholder="+919811223344" /></div>
              <div class="field"><label for="cnt-email">Email</label><input class="input" id="cnt-email" placeholder="ananya@quantrinity.in" /></div>
              <label style="display:flex;align-items:center;gap:8px;font-size:12px;">
                <input type="checkbox" id="cnt-vip" /> VIP Direct-Ring (bypass AI Screener)
              </label>
              <button class="btn primary" id="add-contact-btn" type="button">Save vCard Contact</button>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-head">
            <span class="card-title">Sovereign Address Book</span>
            <span class="badge orange" id="contacts-count-badge">0</span>
          </div>
          <div class="card-body" id="contacts-list"></div>
        </div>
      </div>
    </section>

    <!-- VIEW 3: QuantCalendar (RFC 5545 + QuantMeet) -->
    <section class="view" id="view-calendar">
      <div class="grid-2">
        <div class="card">
          <div class="card-head"><span class="card-title">Schedule RFC 5545 Event + QuantMeet</span></div>
          <div class="card-body">
            <div class="field"><label for="ev-summary">Event Title</label><input class="input" id="ev-summary" placeholder="QuantOS Architecture Sync" /></div>
            <div class="field"><label for="ev-start">Start (ISO UTC)</label><input class="input" id="ev-start" /></div>
            <div class="field"><label for="ev-end">End (ISO UTC)</label><input class="input" id="ev-end" /></div>
            <div class="field"><label for="ev-desc">Notes</label><input class="input" id="ev-desc" placeholder="Agenda & LiveKit conference link auto-created" /></div>
            <button class="btn primary" id="add-event-btn" type="button">Create Event</button>
          </div>
        </div>

        <div class="card">
          <div class="card-head">
            <span class="card-title">Live Calendar Events</span>
            <span class="badge orange" id="events-count-badge">0</span>
          </div>
          <div class="card-body" id="events-list"></div>
        </div>
      </div>
    </section>
  </main>

  <div class="toast" id="toast" role="status"></div>

  <script>
    (function () {
      const pathPrefix = window.location.pathname.startsWith('/pillars/pim') ? '/pillars/pim' : '';
      const api = (p) => pathPrefix + p;
      const esc = (v) => String(v == null ? '' : v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
      const ownerId = () => document.getElementById('owner-input').value.trim() || 'founder-1';

      let selectedCallId = null;

      function toast(msg) {
        const el = document.getElementById('toast');
        el.textContent = msg;
        el.classList.add('show');
        clearTimeout(el._t);
        el._t = setTimeout(() => el.classList.remove('show'), 2600);
      }

      async function reqJson(url, opts) {
        const res = await fetch(api(url), Object.assign({ headers: { 'content-type': 'application/json' } }, opts || {}));
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error((data.error && data.error.message) || ('HTTP ' + res.status));
        return data;
      }

      // Default ISO times for calendar form
      const now = new Date();
      const in1h = new Date(now.getTime() + 3600_000);
      const in2h = new Date(now.getTime() + 7200_000);
      document.getElementById('ev-start').value = in1h.toISOString();
      document.getElementById('ev-end').value = in2h.toISOString();

      // View switcher
      document.querySelectorAll('.tab-btn').forEach((b) => {
        b.addEventListener('click', () => {
          document.querySelectorAll('.tab-btn').forEach((x) => x.classList.remove('active'));
          document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
          b.classList.add('active');
          document.getElementById('view-' + b.getAttribute('data-view')).classList.add('active');
        });
      });

      async function loadCalls() {
        const data = await reqJson('/v1/calls?ownerUserId=' + encodeURIComponent(ownerId()));
        const calls = data.calls || [];
        const el = document.getElementById('calls-list');
        if (calls.length === 0) {
          el.innerHTML = '<div class="mono">0 screened calls yet. Trigger an incoming call above to see Quanty AI answer live.</div>';
          return;
        }
        el.innerHTML = calls.map((c) => {
          const badgeCls = c.state === 'AUTO_BLOCKED' ? 'red' : c.state === 'USER_TAKEOVER' || c.state === 'DIRECT_RING' ? 'green' : 'orange';
          return '<div class="item-row ' + (selectedCallId === c.callId ? 'selected' : '') + '" data-call="' + esc(c.callId) + '">' +
            '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">' +
              '<strong>' + esc(c.fromPhone) + '</strong>' +
              '<span class="badge ' + badgeCls + '">' + esc(c.state) + '</span>' +
            '</div>' +
            '<div class="mono">Intent: ' + esc(c.detectedIntent) + ' · Room: ' + esc(c.roomName) + '</div>' +
          '</div>';
        }).join('');
        el.querySelectorAll('[data-call]').forEach((row) => {
          row.addEventListener('click', () => selectCall(row.getAttribute('data-call')));
        });
      }

      async function selectCall(callId) {
        selectedCallId = callId;
        const data = await reqJson('/v1/calls/' + encodeURIComponent(callId));
        renderCallDetail(data.call);
        loadCalls();
      }

      function renderCallDetail(call) {
        if (!call) return;
        const badge = document.getElementById('call-state-badge');
        badge.textContent = call.state;
        badge.className = 'badge ' + (call.state === 'AUTO_BLOCKED' ? 'red' : call.state === 'USER_TAKEOVER' || call.state === 'DIRECT_RING' ? 'green' : 'orange');

        const turns = (call.transcript || []).map((t) =>
          '<div class="turn ' + esc(t.speaker) + '"><div class="mono" style="margin-bottom:2px;">' + esc(t.speaker) + '</div><div>' + esc(t.text) + '</div></div>'
        ).join('') || '<div class="mono">No speech turns recorded yet.</div>';

        const canTakeover = call.state === 'AI_SCREENING';
        document.getElementById('call-detail').innerHTML =
          '<div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;">' +
            '<div><strong>' + esc(call.fromPhone) + '</strong> &rarr; ' + esc(call.toPhone) + '</div>' +
            '<span class="badge orange">Intent: ' + esc(call.detectedIntent) + ' · Spam Score: ' + esc(call.callerId.spamScore) + '</span>' +
          '</div>' +
          '<div class="mono">LiveKit SIP Directive: ' + esc(call.latestDirective.action) + ' · Room: ' + esc(call.roomName) + '</div>' +
          (call.handoffSummary ? '<div class="item-row"><strong>AI Handoff Summary:</strong><span>' + esc(call.handoffSummary) + '</span></div>' : '') +
          '<div class="transcript-box">' + turns + '</div>' +
          '<div style="display:flex;gap:8px;flex-wrap:wrap;">' +
            '<input class="input" id="caller-speech-input" placeholder="Simulate live caller speech (e.g. Amazon delivery at gate / KYC OTP scam)..." style="flex:1;min-width:200px;" />' +
            '<button class="btn" id="send-speech-btn" type="button">Stream Turn</button>' +
          '</div>' +
          '<div style="display:flex;gap:8px;flex-wrap:wrap;">' +
            (canTakeover ? '<button class="btn takeover" id="takeover-btn" type="button">1-Tap Take Over Call (LiveKit SIP Barge-In)</button>' : '') +
            '<button class="btn danger" id="report-scam-btn" type="button">Report Scam Caller</button>' +
          '</div>';

        const sendSpeechBtn = document.getElementById('send-speech-btn');
        if (sendSpeechBtn) {
          sendSpeechBtn.addEventListener('click', async () => {
            const text = document.getElementById('caller-speech-input').value.trim();
            if (!text) return;
            try {
              const res = await reqJson('/v1/calls/' + encodeURIComponent(call.callId) + '/transcript', {
                method: 'POST',
                body: JSON.stringify({ speaker: 'CALLER', text }),
              });
              renderCallDetail(res.call);
              loadCalls();
              toast('Intent classified: ' + res.call.detectedIntent);
            } catch (err) { toast('Error: ' + err.message); }
          });
        }

        const takeoverBtn = document.getElementById('takeover-btn');
        if (takeoverBtn) {
          takeoverBtn.addEventListener('click', async () => {
            try {
              const res = await reqJson('/v1/calls/' + encodeURIComponent(call.callId) + '/takeover', { method: 'POST' });
              renderCallDetail(res.call);
              loadCalls();
              toast('LIVEKIT BARGE-IN ACTIVE: Quanty muted, user unmuted!');
            } catch (err) { toast('Takeover error: ' + err.message); }
          });
        }

        document.getElementById('report-scam-btn').addEventListener('click', async () => {
          try {
            await reqJson('/v1/caller-id/report', {
              method: 'POST',
              body: JSON.stringify({ phone: call.fromPhone, reporterUserId: ownerId(), category: 'SCAM', note: 'Reported from Live AI Screener' }),
            });
            toast('Reported ' + call.fromPhone + ' to Caller-ID Graph');
          } catch (err) { toast('Report error: ' + err.message); }
        });
      }

      document.getElementById('trigger-call-btn').addEventListener('click', async () => {
        try {
          const fromPhone = document.getElementById('call-from').value.trim();
          const toPhone = document.getElementById('call-to').value.trim();
          const res = await reqJson('/v1/calls/incoming', {
            method: 'POST',
            body: JSON.stringify({ ownerUserId: ownerId(), fromPhone, toPhone, userDisplayName: ownerId() }),
          });
          selectedCallId = res.call.callId;
          renderCallDetail(res.call);
          await loadCalls();
          toast('Call routed -> ' + res.call.state);
        } catch (err) { toast('Call error: ' + err.message); }
      });

      document.getElementById('refresh-calls-btn').addEventListener('click', loadCalls);

      async function loadContacts() {
        const data = await reqJson('/v1/contacts?ownerUserId=' + encodeURIComponent(ownerId()));
        const list = data.contacts || [];
        document.getElementById('contacts-count-badge').textContent = String(list.length);
        const el = document.getElementById('contacts-list');
        if (list.length === 0) {
          el.innerHTML = '<div class="mono">0 saved contacts. Add a VIP contact on the left to enable direct-ring bypass.</div>';
          return;
        }
        el.innerHTML = list.map((c) =>
          '<div class="item-row">' +
            '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">' +
              '<strong>' + esc(c.fn) + '</strong>' +
              '<div style="display:flex;gap:6px;align-items:center;">' +
                (c.isVip ? '<span class="badge green">VIP DIRECT RING</span>' : '<span class="badge orange">TRUSTED</span>') +
                '<a class="btn" style="height:24px;font-size:10.5px;" href="' + api('/v1/contacts/' + encodeURIComponent(c.id) + '/vcard') + '" target="_blank">.vcf</a>' +
              '</div>' +
            '</div>' +
            '<div class="mono">' + esc((c.phones || []).map((p) => p.value).join(', ')) + ' · ' + esc((c.emails || []).map((e) => e.value).join(', ')) + '</div>' +
          '</div>'
        ).join('');
      }

      document.getElementById('add-contact-btn').addEventListener('click', async () => {
        try {
          await reqJson('/v1/contacts', {
            method: 'POST',
            body: JSON.stringify({
              ownerUserId: ownerId(),
              displayName: document.getElementById('cnt-name').value.trim(),
              phone: document.getElementById('cnt-phone').value.trim() || undefined,
              email: document.getElementById('cnt-email').value.trim() || undefined,
              isVip: document.getElementById('cnt-vip').checked,
            }),
          });
          toast('Contact saved & synced to Caller-ID Shield');
          await loadContacts();
        } catch (err) { toast('Contact error: ' + err.message); }
      });

      document.getElementById('lookup-btn').addEventListener('click', async () => {
        try {
          const phone = document.getElementById('lookup-phone').value.trim();
          const data = await reqJson('/v1/caller-id/' + encodeURIComponent(phone) + '?ownerUserId=' + encodeURIComponent(ownerId()));
          const cid = data.callerId;
          document.getElementById('lookup-result').innerHTML =
            '<strong>' + esc(cid.verdict) + '</strong> · Spam Score: ' + esc(cid.spamScore) +
            ' · Reporters: ' + esc(cid.uniqueReporterCount) + ' · Hash: ' + esc(cid.phoneHash.slice(0, 16)) + '...';
        } catch (err) { toast('Lookup error: ' + err.message); }
      });

      async function loadEvents() {
        const data = await reqJson('/v1/calendar/events?ownerUserId=' + encodeURIComponent(ownerId()));
        const list = data.events || [];
        document.getElementById('events-count-badge').textContent = String(list.length);
        const el = document.getElementById('events-list');
        if (list.length === 0) {
          el.innerHTML = '<div class="mono">0 scheduled events. Create an RFC 5545 event on the left.</div>';
          return;
        }
        el.innerHTML = list.map((ev) =>
          '<div class="item-row">' +
            '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">' +
              '<strong>' + esc(ev.summary) + '</strong>' +
              '<a class="btn" style="height:24px;font-size:10.5px;" href="' + api('/v1/calendar/events/' + encodeURIComponent(ev.id) + '/ics') + '" target="_blank">.ics</a>' +
            '</div>' +
            '<div class="mono">' + esc(ev.start) + ' &rarr; ' + esc(ev.end) + '</div>' +
            (ev.conference ? '<div class="mono" style="color:var(--accent);">QuantMeet: ' + esc(ev.conference.joinUrl) + '</div>' : '') +
          '</div>'
        ).join('');
      }

      document.getElementById('add-event-btn').addEventListener('click', async () => {
        try {
          await reqJson('/v1/calendar/events', {
            method: 'POST',
            body: JSON.stringify({
              ownerUserId: ownerId(),
              summary: document.getElementById('ev-summary').value.trim(),
              start: document.getElementById('ev-start').value.trim(),
              end: document.getElementById('ev-end').value.trim(),
              description: document.getElementById('ev-desc').value.trim() || undefined,
              timezone: 'Asia/Kolkata',
              includeLiveKitMeeting: true,
            }),
          });
          toast('RFC 5545 Event created with QuantMeet link');
          await loadEvents();
        } catch (err) { toast('Calendar error: ' + err.message); }
      });

      document.getElementById('owner-input').addEventListener('change', () => {
        loadCalls(); loadContacts(); loadEvents();
      });

      loadCalls();
      loadContacts();
      loadEvents();
    })();
  </script>
</body>
</html>`;
}
