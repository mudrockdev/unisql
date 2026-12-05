-- Seed data for the integration suite: every common type and object kind, and enough rows to page.

CREATE SCHEMA sales;

CREATE TYPE mood AS ENUM ('sad', 'ok', 'happy');
CREATE TYPE address AS (street text, city text);

CREATE TABLE public.users (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name       text NOT NULL,
  email      varchar(200) UNIQUE,
  active     boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT '2024-01-02 03:04:05.678+00',
  note       text
);

INSERT INTO public.users (name, email, note)
SELECT 'user ' || i, 'user' || i || '@example.com', CASE WHEN i % 3 = 0 THEN NULL ELSE 'note ' || i END
FROM generate_series(1, 2000) AS i;

CREATE TABLE public.all_types (
  id          integer PRIMARY KEY,
  c_smallint  smallint,
  c_integer   integer,
  c_bigint    bigint,
  c_numeric   numeric(30, 10),
  c_real      real,
  c_double    double precision,
  c_money     money,
  c_bool      boolean,
  c_char      char(4),
  c_varchar   varchar(20),
  c_text      text,
  c_bytea     bytea,
  c_date      date,
  c_time      time,
  c_timetz    timetz,
  c_timestamp timestamp(6),
  c_timestamptz timestamptz,
  c_interval  interval,
  c_uuid      uuid,
  c_json      json,
  c_jsonb     jsonb,
  c_int_array integer[],
  c_text_array text[],
  c_inet      inet,
  c_cidr      cidr,
  c_macaddr   macaddr,
  c_point     point,
  c_bit       bit(8),
  c_varbit    varbit(16),
  c_tsvector  tsvector,
  c_xml       xml,
  c_int4range int4range,
  c_mood      mood,
  c_address   address,
  c_generated bigint GENERATED ALWAYS AS (c_integer::bigint * 2) STORED
);

INSERT INTO public.all_types VALUES
  (1, 32767, 2147483647, 9223372036854775807, 12345678901234567890.0123456789, 1.5, 3.141592653589793,
   12.34, true, 'abcd', 'varchar', E'multi\nline', '\xdeadbeef', '2024-02-29', '13:14:15.123456',
   '13:14:15+03', '2024-02-29 13:14:15.123456', '2024-02-29 13:14:15.123456+00', '1 year 2 mons 3 days 04:05:06',
   'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', '{"a": [1, 2]}', '{"b": {"c": null}}', '{1,2,3}', '{"x","y z"}',
   '192.168.0.1', '10.0.0.0/8', '08:00:2b:01:02:03', '(1.5,2.5)', B'10101010', B'101', 'a fat cat',
   '<a>b</a>', '[1,10)', 'happy', ROW('Main St', 'Springfield')),
  (2, NULL, NULL, -9223372036854775808, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
   NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
   NULL, NULL);

CREATE TABLE sales.orders (
  id       serial PRIMARY KEY,
  user_id  bigint NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  total    numeric(12, 2) NOT NULL CHECK (total >= 0),
  status   text NOT NULL DEFAULT 'new',
  placed   date NOT NULL DEFAULT '2024-01-01'
);
CREATE INDEX orders_user_idx ON sales.orders (user_id);
CREATE INDEX orders_status_idx ON sales.orders (status) WHERE status <> 'done';

INSERT INTO sales.orders (user_id, total, status)
SELECT 1 + (i % 2000), (i * 7 % 1000) + 0.99, CASE i % 3 WHEN 0 THEN 'done' WHEN 1 THEN 'new' ELSE 'paid' END
FROM generate_series(1, 5000) AS i;

CREATE TABLE sales.events (
  id      bigint NOT NULL,
  happened date NOT NULL,
  kind    text
) PARTITION BY RANGE (happened);
CREATE TABLE sales.events_2024 PARTITION OF sales.events FOR VALUES FROM ('2024-01-01') TO ('2025-01-01');

CREATE TABLE "Mixed Case" ("Weird ""Name""" text);

CREATE VIEW public.active_users AS SELECT id, name FROM public.users WHERE active;
CREATE MATERIALIZED VIEW sales.totals AS
  SELECT user_id, sum(total) AS total FROM sales.orders GROUP BY user_id;

CREATE SEQUENCE sales.invoice_no START 1000;

CREATE FUNCTION sales.order_count(uid bigint) RETURNS bigint
  LANGUAGE sql STABLE AS $$ SELECT count(*) FROM sales.orders WHERE user_id = uid $$;

CREATE PROCEDURE sales.close_order(oid integer)
  LANGUAGE plpgsql AS $$
BEGIN
  UPDATE sales.orders SET status = 'done' WHERE id = oid;
END;
$$;

CREATE FUNCTION sales.touch_status() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  NEW.status := lower(NEW.status);
  RETURN NEW;
END;
$$;
CREATE TRIGGER orders_lower_status BEFORE INSERT OR UPDATE ON sales.orders
  FOR EACH ROW EXECUTE FUNCTION sales.touch_status();
