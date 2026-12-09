sap.ui.define(
  ['sap/fe/core/PageController', 'sap/ui/core/Theming', './sample'],
  (PageController, Theming, sample) =>
    PageController.extend('ecf.spike.ext.Diff', {
      onBack() {
        window.history.back();
      },

      /** The place for the editor is in the page: load the editor and show the change. */
      async onHost() {
        const host = this.byId('host').getDomRef();
        if (!host || host.dataset.filled) return;
        host.dataset.filled = 'yes';
        const started = performance.now();
        const folder = sap.ui.require.toUrl('ecf/spike/editor');
        const { monaco, useWorkerAt } = await import(`${new URL(folder, document.baseURI).href}/editor.js`);
        // `?default-worker` leaves the editor to itself, to see what it then asks of the policy.
        if (!new URLSearchParams(location.search).has('default-worker')) {
          useWorkerAt(`${new URL(folder, document.baseURI).href}/editor.worker.js`);
        }
        this.registerCds(monaco);
        this.monaco = monaco;
        const dark = () => /dark|hcb/.test(Theming.getTheme());
        const editor = monaco.editor.createDiffEditor(host, {
          readOnly: true,
          originalEditable: false,
          automaticLayout: true,
          renderSideBySide: true,
          glyphMargin: true,
          minimap: { enabled: false },
          scrollBeyondLastLine: false,
          theme: dark() ? 'vs-dark' : 'vs',
        });
        Theming.attachApplied(() => monaco.editor.setTheme(dark() ? 'vs-dark' : 'vs'));
        const language = sample.path.endsWith('.abap') ? 'abap' : 'plaintext';
        editor.setModel({
          original: monaco.editor.createModel(sample.before, language),
          modified: monaco.editor.createModel(sample.after, language),
        });
        this.editor = editor;
        this.showFindings();
        editor.onDidUpdateDiff(() => {
          const changes = editor.getLineChanges() ?? [];
          const loaded = Math.round(performance.now() - started);
          const tokens = monaco.editor.tokenize(sample.after, language);
          const kinds = new Set(tokens.flat().map((token) => token.type));
          const text = `Editor ready after ${loaded} ms; ${changes.length} changed blocks; ${kinds.size} kinds of tokens (${[...kinds].slice(0, 6).join(', ')}); ${sample.findings.length} findings; refused by the security policy: ${window.ecfViolations.length}`;
          this.byId('state').setText(text);
          console.log('[ecf-spike]', text);
        });
      },

      /** Findings at their lines: a mark in the margin, the line tinted, the text under the line. */
      showFindings() {
        const { monaco } = this;
        const modified = this.editor.getModifiedEditor();
        modified.createDecorationsCollection(
          sample.findings.map((finding) => ({
            range: new monaco.Range(finding.line, 1, finding.line, 1),
            options: {
              isWholeLine: true,
              className: finding.severity === 'error' ? 'ecfFindingError' : 'ecfFindingWarning',
              glyphMarginClassName: finding.severity === 'error' ? 'ecfGlyphError' : 'ecfGlyphWarning',
              glyphMarginHoverMessage: { value: `**${finding.check}** (${finding.rule}): ${finding.message}` },
              overviewRuler: {
                color: finding.severity === 'error' ? '#bb0000' : '#e9730c',
                position: monaco.editor.OverviewRulerLane.Right,
              },
            },
          })),
        );
        modified.changeViewZones((zones) => {
          for (const finding of sample.findings) {
            const node = document.createElement('div');
            node.className = `ecfZone${finding.severity === 'warning' ? ' ecfZoneWarning' : ''}`;
            node.textContent = `${finding.severity}, ${finding.check} (${finding.rule}): ${finding.message}`;
            zones.addZone({ afterLineNumber: finding.line, heightInLines: 1, domNode: node });
          }
        });
        monaco.editor.setModelMarkers(
          modified.getModel(),
          'ecf',
          sample.findings.map((finding) => ({
            startLineNumber: finding.line,
            endLineNumber: finding.line,
            startColumn: 1,
            endColumn: 200,
            severity: finding.severity === 'error' ? monaco.MarkerSeverity.Error : monaco.MarkerSeverity.Warning,
            message: `${finding.check} (${finding.rule}): ${finding.message}`,
          })),
        );
      },

      /** A small grammar for CDS, which the editor does not bring. */
      registerCds(monaco) {
        if (monaco.languages.getLanguages().some((language) => language.id === 'cds')) return;
        monaco.languages.register({ id: 'cds', extensions: ['.asddls', '.asdcls', '.asbdef'] });
        monaco.languages.setMonarchTokensProvider('cds', {
          ignoreCase: true,
          keywords: sample.cdsKeywords,
          tokenizer: {
            root: [
              [/@[\w.]+/, 'annotation'],
              [/\/\/.*$/, 'comment'],
              [/\/\*/, 'comment', '@comment'],
              [/'[^']*'/, 'string'],
              [/\d+/, 'number'],
              [/[a-z_$][\w$]*/, { cases: { '@keywords': 'keyword', '@default': 'identifier' } }],
              [/[{}()[\]:;,.=<>]/, 'delimiter'],
            ],
            comment: [
              [/\*\//, 'comment', '@pop'],
              [/./, 'comment'],
            ],
          },
        });
      },

      onCds() {
        const { monaco } = this;
        this.editor.setModel({
          original: monaco.editor.createModel(sample.cdsBefore, 'cds'),
          modified: monaco.editor.createModel(sample.cdsAfter, 'cds'),
        });
        const kinds = new Set(monaco.editor.tokenize(sample.cdsAfter, 'cds').flat().map((token) => token.type));
        this.byId('state').setText(`CDS: ${kinds.size} kinds of tokens (${[...kinds].join(', ')}); refused by the security policy: ${window.ecfViolations.length}`);
      },

      onInline(event) {
        this.editor?.updateOptions({ renderSideBySide: !event.getParameter('pressed') });
      },

      onNextFinding() {
        const modified = this.editor.getModifiedEditor();
        const line = modified.getPosition()?.lineNumber ?? 0;
        const next = sample.findings.find((finding) => finding.line > line) ?? sample.findings[0];
        modified.revealLineInCenter(next.line);
        modified.setPosition({ lineNumber: next.line, column: 1 });
        modified.focus();
      },
    }),
);
