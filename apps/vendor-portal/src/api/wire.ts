/**
 * vendor-api's shapes, as the adapters and the mock API use them: from `openapi.json`
 * (`schema.d.ts`). Screens never import this file; they use `model.ts`.
 */
import type { components as RealComponents } from './schema'

type Real = RealComponents['schemas']

// ---- session, me and commission ------------------------------------------------------------------
export type SessionOut = Real['SessionResponse']
export type SessionIn = SessionOut
export type MeOut = Real['Me']
export type MeIn = MeOut
export type UserProfileOut = Real['UserProfile']
export type VendorSummaryOut = Real['VendorSummary']
/** `GET /v1/vendor/commission` (its own route; not on the session). `state` is not_set, proposed, sent_back or agreed. */
export type CommissionOut = Real['CommissionOut']
/** `GET /v1/public/commission-rules` (no token), and `rules` on every commission answer (issue 351). */
export type CommissionRulesOut = Real['CommissionRulesOut']
export type CommissionProposalIn = Real['ProposalIn']
export type MessageOut = Real['Message']

// ---- sign-up -------------------------------------------------------------------------------------
export type SignupBody = Real['SignupRequest']
export type SignupStoreDetails = Real['SignupStoreDetails']

// ---- store details (real since PR 281) ----------------------------------------------------------
/** Flat, as Build 2 drew it; the topics are loosely typed objects, read defensively. */
export type StoreDetailsOut = Real['StoreDetailsOut']
export type StoreBrandIn = Real['BrandIn']
export type StoreContactIn = Real['ContactIn']
export type StoreDeliveryIn = Real['DeliveryIn']
export type StoreReturnsIn = Real['ReturnsIn']
export type StorePaymentIn = Real['PaymentIn']
export type StorePayoutIn = Real['PayoutIn']
export type StoreBusinessIn = Real['BusinessIn']
/** `GET /v1/public/ifsc/{code}`; `branch` is null until vendor-api bundles RBI's list. */
export type IfscOut = Real['IfscBankOut']

// ---- products ------------------------------------------------------------------------------------
export type ProductOut = Real['ProductOut']
export type RevisionOut = Real['RevisionOut']
export type VariantOut = Real['VariantOut']
export type ImageOut = Real['ImageOut']
export type ProductContentBody = Real['ProductContentBody']
export type CreateProductBody = Real['CreateProductBody']
export type VariantBody = Real['VariantBody']
export type ImageBody = Real['ImageBody']
export type ApiPhotoAngle = Real['PhotoAngle']
export type ApiGender = Real['Gender']
export type ProductSummaryOut = Real['ProductSummaryOut']
export type ApiProductSort = Real['ProductSort']
export type ProductPageOut = Real['ProductPageOut']

// ---- reviews, team, import, uploads --------------------------------------------------------------
export type SubmissionOut = Real['SubmissionOut']
export type SubmissionPageOut = Real['SubmissionPageOut']
export type UserOut = Real['UserOut']
export type ImportReportOut = Real['ImportReportOut']
export type ApiImportMode = Real['ImportMode']
export type AssetOut = Real['AssetOut']
export type AssetKind = Real['AssetKind']
export type SignResponse = Real['SignResponse']

// ---- orders (issue 459) -------------------------------------------------------------------------------
export type OrderSummaryOut = Real['OrderSummaryOut']
export type OrderPageOut = Real['OrderPageOut']
export type OrderDetailOut = Real['OrderDetailOut']
export type OrderItemOut = Real['OrderItemOut']
export type OrderHistoryOut = Real['OrderHistoryOut']
/** What Core said the order is now, in answer to a confirm, ship or cancel. */
export type OrderStateOut = Real['OrderState']
export type ShipOrderBody = Real['ShipOrderRequest']

// ---- brand profile -------------------------------------------------------------------------------
export type DraftOut = Real['DraftOut']
export type BrandProfileOut = Real['BrandProfileOut']
export type BrandProfileBody = Real['BrandProfileBody']

// ---- size charts (real since PR 281) ------------------------------------------------------------
export type SizeChartOut = Real['SizeChartOut']
export type SizeChartBody = Real['SizeChartIn']
/** vendor-api takes the group as a free path segment and answers 404 for anything else. */
export type ApiSizeChartGroup = 'bottoms' | 'tops' | 'dresses' | 'jackets'
