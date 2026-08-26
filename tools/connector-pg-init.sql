CREATE USER source_reader WITH PASSWORD 'reader_pw';

CREATE TABLE counterparties (
  id bigint PRIMARY KEY,
  name text NOT NULL,
  inn text NOT NULL
);

INSERT INTO counterparties (id, name, inn) VALUES
  (1, 'ООО Альфа Трейд', '7707083893'),
  (2, 'ООО Бета Логистика', '7707083894'),
  (3, 'ООО Гамма Снаб', '7707083895');

GRANT SELECT ON counterparties TO source_reader;
