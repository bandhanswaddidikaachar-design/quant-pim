# quant-pim

> **Wave:** W1 · **Domains:** calendar.quantrinity.in, contacts.quantrinity.in

Independent QuantCalendar (CalDAV/Booking) + QuantContacts (CardDAV + Truecaller-Killer Live AI Call Screener & Spam Caller-ID Graph)

## Verified Permissive Open-Source Stack

| Upstream Repository | License | Integration Pattern |
| :--- | :---: | :---: |
| `emersion/go-webdav` | `MIT` | `pinned-crate` |
| `livekit/sip` | `Apache-2.0` | `sidecar` |
| `livekit/agents` | `Apache-2.0` | `sidecar` |
| `pipecat-ai/pipecat` | `BSD-2-Clause` | `pinned-crate` |

## Architectural Laws
- **Isolated Database(s):** `quant_calendar`, `quant_contacts`
- **Event Spine Prefix:** `quant.pim.*`
- **Quanty MCP Endpoint:** `/mcp`
- **License Policy:** Strictly permissive (`MIT`, `Apache-2.0`, `BSD-2/3`, isolated `MPL-2.0`). Zero AGPL/GPL.
