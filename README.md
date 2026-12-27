# LINVAU for Obsidian

Publish individual notes as **live links**. Choose a note, get a link, and every time you save, readers see the new version. Pause, resume, regenerate or unpublish the link at any time. Review changes before they go live, protect a note with a password, and share a QR code.

Readers need no account and no Obsidian.

## Video

[![Watch the LINVAU video](https://img.youtube.com/vi/1W1Ah0-rDhs/hqdefault.jpg)](https://youtu.be/1W1Ah0-rDhs)

## Install

1. In Obsidian: **Settings → Community plugins → Browse**, search for **LINVAU**, install and enable it.
2. Open a note and run the command **LINVAU: Publish current note (or sync now)**. The first time, you connect with your email: we send you a 6-digit code, no password.


## Plans

| | Free | Pro |
|---|---|---|
| Active shared notes | 3 | No limit |
| Password, Review mode, QR code (PNG or SVG, with the LINVAU logo in the centre) | Yes | Yes |
| Custom link name, search indexing | — | Yes |
| Version history kept | 7 days | 90 days |
| Reader themes (5 predefined looks for the note body) | — | Yes |

Prices and the full plan comparison: <https://linvau.com/#pricing>. Upgrade from **Settings → LINVAU → Plan** or with the command **Upgrade to Pro**. A Pro subscription can be cancelled at any time from **Manage subscription**; there is a 10-day money-back guarantee. When an account goes back to Free, notes over the limit are **paused, not deleted**, and resume when you upgrade again.

## Disclosures

These are required by Obsidian's developer policies:

- **Account required to publish.** Installing and exploring the plugin needs no account. Publishing needs a LINVAU account (email and a code; no password). Readers of your links never need one.
- **Payment required for full access.** Pro is a paid subscription. The plugin does not process payments and never sees card data: it opens the payment page of **Creem** (our payment provider and merchant of record) in your browser. The plugin only receives your plan and subscription status from the LINVAU server.
- **Network use.** Only the notes you choose to publish (and the attachments they embed) are sent to `api.linvau.com`; readers open them at `linvau.online`. The plugin also asks that server for your plan and subscription status. Nothing else in your vault is read or uploaded.
- **AI review (optional, only when LINVAU switches it on for your account).** «Review before publishing (AI)…» first asks who the note is for (a client, your team, the general public or students), runs automatic checks on your device and, only when you press «Analyse with AI» or «Ask», sends **the text of that one note** to the LINVAU server, which has it processed by **Cloudflare Workers AI** to produce the answer. The plugin asks for your consent the first time. LINVAU does not store the text or the answer and does not use them to train models. The answer includes a publish/review/do-not-publish verdict, a suggested summary for readers, sensitive data with what to do about it, and passages that audience may not follow. Pro includes a monthly allowance; Free has a small trial.
- **Listen (audio, optional, only when LINVAU switches it on for your account).** If you turn on «Listen to note» for a published note, readers get a button that reads it aloud. The text of that published note is sent by the LINVAU server to **Cloudflare Workers AI** to generate the speech; the audio is cached on LINVAU's storage and deleted when the note changes, is unpublished or the account is deleted. Free accounts get a small number of conversions; replaying a saved audio is free. Nothing is sent from your device for this: it only switches the option.
- **Reader themes (Pro).** From the note's menu or the command «Reader theme of current note…» you pick one of five predefined looks (Professional, Elegant, Technical, Minimal, Warm) for how readers see the text of the note, in light and dark. It is a setting of the note: nothing is published again, and the choice only sends the theme name to the LINVAU server. A theme replaces the note's own CSS snippet for readers; choosing «My own style» brings the snippet back.
- **Properties (frontmatter) are removed on your device** before anything is sent.
- **Local storage.** This device's session (a renewable token) is kept in Obsidian's local storage for the vault, never inside the vault, so it does not travel with sync or git.
- **Closed-source service.** This plugin is MIT-licensed. The LINVAU server that stores and serves published notes is proprietary.
- **No client-side telemetry.** The plugin keeps a local event log you can copy manually with **Copy diagnostics** (it contains no note content). The server keeps short-lived technical logs; see the Privacy Policy.
- **No ads.** Published pages show a small LINVAU mark in their status bar; it is part of the published page, not an ad inside the plugin.
- **Not affiliated with Obsidian.**

## Link options (Pro)

Add these properties to a note. They are applied when the note is saved; a refusal (name taken, not Pro) is shown once and the note keeps its normal link.

```yaml
linvau-slug: my-proposal     # the link becomes …/n/my-proposal (the old one stops working)
linvau-indexable: true       # search engines may index the note (not for password-protected notes)
linvau-audio: true           # readers get a «Listen» button (needs Listen enabled for your account)
```

Remove `linvau-slug` to go back to the random link. Your notes, plan and billing are also available in the web portal at `https://api.linvau.com/app`.

## The panel

Open it from the status bar or the command palette. It shows your account and plan, the actions for the open note (visit, copy link, QR code, pause, regenerate, review mode, embedded content, password, unpublish), the AI tools, the notes of this vault and the notes you published from your other devices. Sync metrics, the event log and diagnostics are hidden by default: turn on **Settings → Linvau → Show technical details** if support asks for them. «Copy diagnostics» and «Sync all» stay in the command palette.

The QR code is drawn with round modules and the LINVAU wordmark in the centre, and can be copied or saved as PNG or SVG.

## Commands

| Command | What it does |
|---|---|
| Publish current note (or sync now) | Creates the link (first time) and copies it; afterwards forces a sync |
| Copy link of current note | Copies the live link |
| Pause / Resume link | Readers see "paused" immediately; same link and QR on resume |
| Regenerate link | Old link stops working; a new one is created |
| Unpublish current note | Removes the link and all versions from the server |
| Set or change password… / Remove password | Readers must enter it to open the note |
| Switch to Review mode / Live mode, Publish revision… | Saves wait until you publish them |
| Embedded content of current note… | Choose which embedded notes and attachments are published |
| Review current note before publishing (AI)… | Appears when available for your account: automatic checks, AI review and questions about this note |
| Upgrade to Pro… | Opens the payment page in your browser |
| Manage subscription (billing portal) | Cancel, change card, download invoices |
| Connect / Disconnect this device | Email + 6-digit code. Disconnecting keeps your links online |
| Resolve conflict of current note | Appears only if another device published a different version |
| Open sync panel | Sync latency, notes published from this vault and from your other devices, event log |
| Copy diagnostics | Copies a JSON report (no note content) |

## Privacy, terms and support

- [Terms](https://linvau.com/terms/) · [Privacy Policy](https://linvau.com/privacy/) · [Support](https://linvau.com/support/)
- Support: support@linvau.com (Monday to Friday, 9:00–17:00 Argentina time). Report abusive content: abuse@linvau.com.
- **Delete your account:** Settings → LINVAU → Account → *Delete account…*. It removes your account and every published note from LINVAU at once (type your email to confirm). Notes in your vault are never touched. Cancel an active Pro subscription first (the plugin opens the portal for you).
- **Side panel:** list links in the `linvau-panel` property. Besides YouTube, Vimeo, Loom, Figma, Miro, Google Slides and diagrams.net, **Desmos** graphs (`desmos.com/calculator/…`, `/geometry/…`, `/3d/…`) open inside the panel. In the reader, click any image to see it full screen.

## Development

```bash
npm install
npm run dev     # watch build into main.js
npm run build   # typecheck + production build
```

Release: `npm version patch && git push --follow-tags` (or Actions → *Release plugin* → Run workflow). The workflow attaches `main.js`, `manifest.json` and `styles.css` to a GitHub release. The tag must equal the version in `manifest.json` (no "v").

## License

MIT, see [LICENSE](LICENSE). Third-party software: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
