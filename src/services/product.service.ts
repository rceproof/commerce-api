import * as productRepository from '../repositories/product.repository';
import { NotFoundError } from '../errors/AppError';

// 상품 목록
export function listProducts() {
  return productRepository.findAll();
}

// 상품 상세 — 없으면 404 (NotFoundError → 중앙 핸들러가 변환)
export async function getProduct(id: number) {
  const product = await productRepository.findById(id);
  if (!product) {
    throw new NotFoundError('상품을 찾을 수 없습니다');
  }
  return product;
}
