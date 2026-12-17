exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.sql(`
    -- 결제 하나는 "주문 결제" 또는 "포인트 충전" 중 하나
    ALTER TABLE payments ALTER COLUMN order_id DROP NOT NULL;

    -- 포인트를 충전받을 회원 (주문 결제면 NULL)
    ALTER TABLE payments ADD COLUMN charge_user_id INTEGER;

    -- 둘 중 정확히 하나만 채워져 있어야 저장됨
    ALTER TABLE payments ADD CONSTRAINT payments_one_target_check
      CHECK (num_nonnulls(order_id, charge_user_id) = 1);
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE payments DROP CONSTRAINT payments_one_target_check;
    ALTER TABLE payments DROP COLUMN charge_user_id;

    -- 충전 결제 기록이 남아 있으면 여기서 실패하고 전부 롤백됨 (결제 기록을 지우지 않기 위해)
    ALTER TABLE payments ALTER COLUMN order_id SET NOT NULL;
  `);
};
