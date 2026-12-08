-- TypeScript imports and exports, and the table Phase 2 resolves them into.
-- TypeScript resolves an import by file, not by dotted name, so these sit beside
-- ci_import_map (Java/Kotlin) rather than in it.

-- One row per import binding: `local` in the importing file is `imported_name` of the
-- module `specifier` ('default', a named export, or '*' for `import * as X`).
CREATE TABLE ci_ts_imports (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  file_id       UUID NOT NULL REFERENCES ci_files(id) ON DELETE CASCADE,
  local_name    TEXT NOT NULL,
  imported_name TEXT NOT NULL,
  specifier     TEXT NOT NULL,
  line          INT NOT NULL
);

CREATE INDEX idx_ci_ts_imports_file ON ci_ts_imports(file_id);

-- One row per exported name (NULL for `export * from`): a binding of the file
-- (`local_name`; `wrapped` for X in a default export `hoc(X)` / `hoc(…)(X)`), or a name
-- of another module (`specifier` + `imported_name`, '*' for `export * as X from`).
-- Both NULL for an anonymous default export.
CREATE TABLE ci_ts_exports (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  file_id       UUID NOT NULL REFERENCES ci_files(id) ON DELETE CASCADE,
  exported_name TEXT,
  local_name    TEXT,
  specifier     TEXT,
  imported_name TEXT,
  wrapped       BOOLEAN NOT NULL DEFAULT false,
  line          INT NOT NULL
);

CREATE INDEX idx_ci_ts_exports_file ON ci_ts_exports(file_id);

-- Rebuilt repo-wide on every index run that changed a file (symbol ids change when a
-- target file is re-extracted). role 'import': `name` is a local binding of file_id;
-- role 'export': `name` is a name file_id exports (re-exports and `export *` followed).
-- The target is a symbol, or a module (a file) for a namespace binding. Only resolved
-- names have a row.
CREATE TABLE ci_ts_bindings (
  file_id          UUID NOT NULL REFERENCES ci_files(id) ON DELETE CASCADE,
  role             TEXT NOT NULL CHECK (role IN ('import', 'export')),
  name             TEXT NOT NULL,
  target_symbol_id UUID REFERENCES ci_symbols(id) ON DELETE CASCADE,
  target_file_id   UUID REFERENCES ci_files(id) ON DELETE CASCADE,
  PRIMARY KEY (file_id, role, name),
  CHECK ((target_symbol_id IS NULL) <> (target_file_id IS NULL))
);

CREATE INDEX idx_ci_ts_bindings_symbol ON ci_ts_bindings(target_symbol_id);
CREATE INDEX idx_ci_ts_bindings_target_file ON ci_ts_bindings(target_file_id);
