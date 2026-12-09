/**
 * The abaplint configuration ECF uses for a repository that brings none (`abaplint.json` on its
 * governing branch). It asks for what makes code fail in a system or mislead a reader, and for
 * nothing that is a matter of taste: a project that wants more writes its own.
 */
export const DEFAULT_ABAPLINT_CONFIG = JSON.stringify(
  {
    global: { files: '/src/**/*.*' },
    syntax: { version: 'v757', errorNamespace: '^(Z|Y|LCL_|LTC_|LIF_)' },
    rules: {
      parser_error: true,
      check_syntax: true,
      unknown_types: true,
      unknown_variable: true,
      implement_methods: true,
      begin_end_names: true,
      unused_variables: { severity: 'Warning' },
      obsolete_statement: { severity: 'Warning' },
      exit_or_check: { severity: 'Warning' },
      max_one_statement: { severity: 'Warning' },
      method_length: { statements: 100, severity: 'Warning' },
      line_length: { length: 255 },
    },
  },
  null,
  1,
);
