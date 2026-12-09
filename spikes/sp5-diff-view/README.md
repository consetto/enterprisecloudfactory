# Spike SP-5: the diff editor in a Fiori elements page

Run on 2026-12-09. Result in the architecture, section 12.7.

**Question.** Does an open-source editor with a diff view and ABAP highlighting work inside a
Fiori elements custom page, behind a strict content security policy, with its worker served from
the same origin? Can CDS be highlighted?

**Answer.** Yes, with Monaco 0.58.0 in SAPUI5 1.148 (long-term version), on two conditions: ECF
tells the editor where its worker file is, and the policy allows inline styles.

## What is here

| Path | What it is |
| --- | --- |
| `src/editor.js` | The parts of the editor ECF needs: core, diff view, search, hover, folding, and the languages ABAP, XML, YAML and Markdown |
| `build.mjs` | Builds the editor and its worker into `webapp/editor/` with esbuild, as modules a page loads from its own origin |
| `webapp/` | A Fiori elements application: a list report on the runs of the backend, and a custom page that holds the diff editor with findings |
| `server.mjs` | Stands in for the application router: static files, the backend behind `/odata`, and the policy on every answer |

## To repeat it

```sh
npm install --workspaces=false
npm run build                 # add "-- --full" to compare with the whole editor
npm start                     # needs the ECF backend on port 4004; then http://localhost:4010
```

`ECF_SPIKE_POLICY=nostyle npm start` withholds inline styles. The address parameter
`?default-worker` leaves the editor to find its worker itself.

## The policy that works

```
default-src 'self'; script-src 'self' https://ui5.sap.com;
style-src 'self' https://ui5.sap.com 'unsafe-inline';
font-src 'self' https://ui5.sap.com data:; img-src 'self' https://ui5.sap.com data:;
connect-src 'self' https://ui5.sap.com; worker-src 'self';
object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'
```

No `unsafe-eval`, no scripts or workers from `blob:` or `data:` addresses.

## What was seen

| Case | Result |
| --- | --- |
| List report on the real runs, under the policy | Works; nothing refused |
| Custom page with the diff editor, ABAP, side by side and unified | Works; nothing refused; the diff is computed in the worker |
| Findings | A mark in the margin with the text on hover, the line tinted, the text under the line, a mark in the overview at the right |
| Dark theme (`sap_horizon_dark`) | The editor follows with its dark theme |
| CDS | Highlighted by a grammar of about twenty lines; the editor brings none |
| Keyboard | The editor's accessible diff viewer opens with F7 |
| The editor left to find its worker | It asks for a worker from a `blob:` address; the policy refuses, and no diff appears |
| The policy without inline styles | The editor is refused style elements and style attributes and loses its colours; UI5 was refused nothing on these pages |

## Size

| Build | Files | Size | Compressed |
| --- | --- | --- | --- |
| What ECF needs | 11 | 4.0 MB | 1.1 MB |
| The whole editor | 98 | 5.3 MB | 1.4 MB |

The page loads the editor only when a diff is opened. Locally the editor was ready 100 to 180 ms
after that.

## Not checked

The real application router on BTP, where the policy is set in its configuration; browsers other
than Chrome; files of many thousand lines; a full assessment of accessibility.
