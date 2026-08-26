-- Throwaway source SQL Server used by tools/connector-pg-acceptance.mjs to prove the JDBC
-- pull path against a second JDBC vendor. The schema is created by the acceptance script
-- after the server healthcheck passes; DataPulse reaches it only as source-mssql:1433 on the
-- internal backend network.

CREATE LOGIN source_reader WITH PASSWORD = 'reader_pw', CHECK_POLICY = OFF, CHECK_EXPIRATION = OFF;
GO

CREATE DATABASE source;
GO

USE source;
GO

CREATE TABLE counterparties (
  id bigint PRIMARY KEY,
  name nvarchar(255) NOT NULL,
  inn nvarchar(20) NOT NULL
);
GO

INSERT INTO counterparties (id, name, inn) VALUES
  (1, N'ООО Альфа Трейд', N'7707083893'),
  (2, N'ООО Бета Логистика', N'7707083894'),
  (3, N'ООО Гамма Снаб', N'7707083895');
GO

CREATE USER source_reader FOR LOGIN source_reader;
GO

GRANT SELECT ON counterparties TO source_reader;
GO
