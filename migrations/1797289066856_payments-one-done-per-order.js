exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.sql(`
    -- 주문 하나에 완료된 결제(DONE)는 1개만 (앱의 주문 잠금이 뚫려도 DB가 막는 마지막 방어선)
    CREATE UNIQUE INDEX payments_one_done_per_order_idx
      ON payments (order_id)
      WHERE status = 'DONE';
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP INDEX IF EXISTS payments_one_done_per_order_idx;
  `);
};
