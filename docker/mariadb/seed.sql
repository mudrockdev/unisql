-- Seed data for the integration suite: every common type and object kind, and enough rows to page.
-- Runs as root in the `unisql` database.

CREATE DATABASE sales;
GRANT ALL PRIVILEGES ON sales.* TO 'unisql'@'%';
USE unisql;
SET SESSION max_recursive_iterations = 10000;

CREATE TABLE users (
  id         BIGINT AUTO_INCREMENT PRIMARY KEY,
  name       VARCHAR(100) NOT NULL,
  email      VARCHAR(200) UNIQUE,
  active     BOOLEAN NOT NULL DEFAULT TRUE,
  created_at DATETIME(3) NOT NULL DEFAULT '2024-01-02 03:04:05.678',
  note       TEXT
);

INSERT INTO users (name, email, note)
WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
SELECT CONCAT('user ', i), CONCAT('user', i, '@example.com'), IF(i % 3 = 0, NULL, CONCAT('note ', i)) FROM n;

CREATE TABLE all_types (
  id           INT PRIMARY KEY,
  c_tinyint    TINYINT,
  c_smallint   SMALLINT,
  c_mediumint  MEDIUMINT,
  c_int        INT,
  c_bigint     BIGINT,
  c_ubigint    BIGINT UNSIGNED,
  c_decimal    DECIMAL(30, 10),
  c_float      FLOAT,
  c_double     DOUBLE,
  c_bit        BIT(8),
  c_bool       BOOLEAN,
  c_char       CHAR(4),
  c_varchar    VARCHAR(20),
  c_text       TEXT,
  c_blob       BLOB,
  c_binary     BINARY(4),
  c_enum       ENUM('sad', 'ok', 'happy'),
  c_set        SET('a', 'b', 'c'),
  c_date       DATE,
  c_time       TIME(6),
  c_datetime   DATETIME(6),
  c_timestamp  TIMESTAMP(6) NULL,
  c_year       YEAR,
  c_json       JSON,
  c_point      POINT,
  c_generated  BIGINT GENERATED ALWAYS AS (c_int * 2) STORED
);

INSERT INTO all_types (id, c_tinyint, c_smallint, c_mediumint, c_int, c_bigint, c_ubigint, c_decimal,
  c_float, c_double, c_bit, c_bool, c_char, c_varchar, c_text, c_blob, c_binary, c_enum, c_set, c_date,
  c_time, c_datetime, c_timestamp, c_year, c_json, c_point) VALUES
  (1, 127, 32767, 8388607, 2147483647, 9223372036854775807, 18446744073709551615,
   12345678901234567890.0123456789, 1.5, 3.141592653589793, b'10101010', TRUE, 'abcd', 'varchar',
   'multi\nline', X'DEADBEEF', X'01020304', 'happy', 'a,c', '2024-02-29', '13:14:15.123456',
   '2024-02-29 13:14:15.123456', '2024-02-29 13:14:15.123456', 2024, '{"a": [1, 2]}', POINT(1.5, 2.5)),
  (2, NULL, NULL, NULL, NULL, -9223372036854775808, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
   NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);

CREATE TABLE `Mixed Case` (`Weird ``Name``` TEXT);

CREATE VIEW active_users AS SELECT id, name FROM users WHERE active;

CREATE TABLE sales.orders (
  id      INT AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  total   DECIMAL(12, 2) NOT NULL CHECK (total >= 0),
  status  VARCHAR(10) NOT NULL DEFAULT 'new',
  placed  DATE NOT NULL DEFAULT '2024-01-01',
  KEY orders_user_idx (user_id),
  CONSTRAINT orders_user_fk FOREIGN KEY (user_id) REFERENCES unisql.users (id) ON DELETE CASCADE
);

INSERT INTO sales.orders (user_id, total, status)
WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
SELECT 1 + (i % 2000), (i * 7 % 1000) + 0.99, ELT(1 + i % 3, 'done', 'new', 'paid') FROM n;

DELIMITER //
CREATE FUNCTION sales.order_count(uid BIGINT) RETURNS BIGINT
  READS SQL DATA
BEGIN
  RETURN (SELECT COUNT(*) FROM sales.orders WHERE user_id = uid);
END//

CREATE PROCEDURE sales.close_order(IN oid INT)
BEGIN
  UPDATE sales.orders SET status = 'done' WHERE id = oid;
END//

CREATE TRIGGER sales.orders_lower_status BEFORE INSERT ON sales.orders
FOR EACH ROW
BEGIN
  SET NEW.status = LOWER(NEW.status);
END//
DELIMITER ;

CREATE SEQUENCE sales.invoice_no START WITH 1000;

-- for the socket tests: no password, and 'localhost' is only reachable through the unix socket
CREATE USER 'peer'@'localhost';
GRANT ALL PRIVILEGES ON unisql.* TO 'peer'@'localhost';
GRANT ALL PRIVILEGES ON sales.* TO 'peer'@'localhost';

-- marks the end of the seed
CREATE TABLE seed_done (id INT);
