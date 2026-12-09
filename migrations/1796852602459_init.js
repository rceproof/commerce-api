exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.sql(`
    -- 사용자
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      email VARCHAR(255) NOT NULL UNIQUE,
      password VARCHAR(255) NOT NULL,
      created_at TIMESTAMP DEFAULT now(),
      points INTEGER NOT NULL DEFAULT 0
    );

    -- 대소문자 무관 중복 방지 (함수 인덱스)
    CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_idx ON users (lower(email));

    -- 상품
    CREATE TABLE IF NOT EXISTS products (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      price INTEGER NOT NULL
    );

    -- 주문
    CREATE TABLE IF NOT EXISTS orders (
      order_id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      product VARCHAR(255) NOT NULL,
      quantity INTEGER NOT NULL,
      created_at TIMESTAMP DEFAULT now(),
      product_id INTEGER,
      total INTEGER,
      status VARCHAR(20) NOT NULL DEFAULT 'active'
    );

    -- 주문 조회 성능: user_id 인덱스 (GET /orders)
    CREATE INDEX IF NOT EXISTS orders_user_id_idx ON orders (user_id);

    -- 결제 (한 주문에 결제 시도가 여러 번 생길 수 있어 orders와 분리)
    CREATE TABLE IF NOT EXISTS payments (
      id SERIAL PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES orders(order_id),
      order_uid VARCHAR(64) NOT NULL UNIQUE,
      amount INTEGER NOT NULL CHECK (amount > 0),
      payment_key VARCHAR(200) UNIQUE,
      status VARCHAR(20) NOT NULL DEFAULT 'READY' CHECK (status IN ('READY','DONE','CANCELED','FAILED')),
      created_at TIMESTAMP DEFAULT now(),
      approved_at TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS payments_order_id_idx ON payments (order_id);

    -- 상품 시드 (products가 비었을 때만 삽입 — 기존 DB에선 건너뜀)
    INSERT INTO products (name, price)
    SELECT * FROM (VALUES ('노트북', 1200000), ('마우스', 25000)) AS v(name, price)
    WHERE NOT EXISTS (SELECT 1 FROM products);
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP TABLE IF EXISTS payments;
    DROP TABLE IF EXISTS orders;
    DROP TABLE IF EXISTS products;
    DROP TABLE IF EXISTS users;
  `);
};
