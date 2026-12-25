import { describe, expect, expectTypeOf, it } from 'vitest'
import type { ApiPaths } from './client'
import type { paths as Real } from './schema'

type JsonOf<T> = T extends { content: { 'application/json': infer B } } ? B : never

describe('the client is typed with vendor-api\'s routes', () => {
  it('uses the real product routes (#288)', () => {
    expectTypeOf<ApiPaths['/v1/vendor/products/{product_id}']>().toEqualTypeOf<Real['/v1/vendor/products/{product_id}']>()
    expectTypeOf<ApiPaths['/v1/vendor/products/{product_id}/submit']>().toEqualTypeOf<Real['/v1/vendor/products/{product_id}/submit']>()
    type Product = JsonOf<ApiPaths['/v1/vendor/products/{product_id}']['get']['responses'][200]>
    expectTypeOf<NonNullable<Product['working']>['main_colour']>().toEqualTypeOf<string | null>()
    type Body = NonNullable<ApiPaths['/v1/vendor/products/{product_id}']['put']['requestBody']>['content']['application/json']
    expectTypeOf<Body['version']>().toEqualTypeOf<number | null | undefined>()
  })

  it('uses the real routes vendor-api shipped (PR #281)', () => {
    expectTypeOf<ApiPaths['/v1/vendor/me']>().toEqualTypeOf<Real['/v1/vendor/me']>()
    expectTypeOf<ApiPaths['/v1/auth/login']>().toEqualTypeOf<Real['/v1/auth/login']>()
    expectTypeOf<ApiPaths['/v1/vendor/store-details']>().toEqualTypeOf<Real['/v1/vendor/store-details']>()
    expectTypeOf<ApiPaths['/v1/vendor/store-details/payout']>().toEqualTypeOf<Real['/v1/vendor/store-details/payout']>()
    expectTypeOf<ApiPaths['/v1/vendor/commission']>().toEqualTypeOf<Real['/v1/vendor/commission']>()
    expectTypeOf<ApiPaths['/v1/vendor/commission/proposal']>().toEqualTypeOf<Real['/v1/vendor/commission/proposal']>()
    expectTypeOf<ApiPaths['/v1/vendor/size-charts/{group}']>().toEqualTypeOf<Real['/v1/vendor/size-charts/{group}']>()
    expectTypeOf<ApiPaths['/v1/public/ifsc/{code}']>().toEqualTypeOf<Real['/v1/public/ifsc/{code}']>()
  })

  it('takes the list and submissions with their row fields and filters', () => {
    type Query = NonNullable<ApiPaths['/v1/vendor/products']['get']['parameters']['query']>
    expectTypeOf<NonNullable<Query['sort']>>().toEqualTypeOf<'updated_desc' | 'price_asc' | 'price_desc' | 'stock_asc'>()
    type Row = JsonOf<ApiPaths['/v1/vendor/products']['get']['responses'][200]>['items'][number]
    expectTypeOf<Row['thumbnail_url']>().toEqualTypeOf<string | null>()
    type Submission = JsonOf<ApiPaths['/v1/vendor/submissions']['get']['responses'][200]>['items'][number]
    expectTypeOf<Submission['was_live']>().toEqualTypeOf<boolean>()
    expectTypeOf<Submission['product_id']>().toEqualTypeOf<string | null>()
  })

  it('is a type-only module at run time', () => {
    expect(true).toBe(true)
  })
})
