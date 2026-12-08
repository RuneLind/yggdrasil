-- TypeScript module-level static property assignments `X.p = Y` (identifiers on both
-- sides), e.g. `Table.DataCell = DataCell`. A call or JSX chain that reaches symbol X and
-- names member p resolves to the symbol Y of the same file.
CREATE TABLE ci_ts_static_props (
  file_id       UUID NOT NULL REFERENCES ci_files(id) ON DELETE CASCADE,
  object_name   TEXT NOT NULL,
  property_name TEXT NOT NULL,
  value_name    TEXT NOT NULL,
  line          INT NOT NULL
);

CREATE INDEX idx_ci_ts_static_props_file ON ci_ts_static_props(file_id);
