exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.sql(`
    -- 주문마다 결제 수단 하나 (포인트 또는 카드)
    -- 기존 주문은 모두 포인트가 차감됐으므로 'point'로 채움
    ALTER TABLE orders
      ADD COLUMN payment_method VARCHAR(10) NOT NULL DEFAULT 'point'
      CONSTRAINT orders_payment_method_check CHECK (payment_method IN ('point', 'card'));
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE orders DROP COLUMN IF EXISTS payment_method;
  `);
};
