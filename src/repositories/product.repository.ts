import pool from '../db';

// products 테이블 행 (조회 결과 DTO)
export interface Product {
  id: number;
  name: string;
  price: number;
}

// 상품 전체 목록 (id 오름차순)
export async function findAll(): Promise<Product[]> {
  const result = await pool.query('SELECT * FROM products ORDER BY id');
  return result.rows;
}

// id로 상품 1개 조회 (없으면 null)
export async function findById(id: number): Promise<Product | null> {
  const result = await pool.query('SELECT * FROM products WHERE id = $1', [id]);
  return result.rows[0] ?? null;
}
