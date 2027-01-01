import { zodResolver } from '@hookform/resolvers/zod'
import { useEffect } from 'react'
import { useForm } from 'react-hook-form'
import { z } from 'zod'
import type * as M from '../../../api/model'
import { vendorDetailCopy } from '../../../copy/vendors'
import { rateField, rateText, toBps, waitingProposal } from '../../../lib/commission'
import { isApplication } from '../list/VendorTable'

const e = vendorDetailCopy.approval.errors
export const AGREEMENT_REF = 'signed_offline'

// Commission is typed as a percentage (the API takes basis points), so "12.5" stays exact, and
// follows the commission rules vendor-api sends (#351). There is no default rate: the field starts
// from the brand's proposal, or empty.
const approvalSchema = (rules: M.CommissionRules, asksOwnWork: boolean) =>
  z.object({
    commission: rateField(rules),
    agreement: z.boolean().refine((v) => v, e.agreement),
    own_work: z.boolean().refine((v) => v || !asksOwnWork, e.ownWork),
  })

export type ApprovalValues = z.infer<ReturnType<typeof approvalSchema>>

// An application with a link is approved only once the reviewer has looked at it; vendor-api refuses
// otherwise. A reactivation is not asked.
export const asksOwnWork = (vendor: M.VendorDetail) => isApplication(vendor) && Boolean(vendor.application.instagram_or_website)

// API field names on a 422, mapped to the form's own fields.
export const apiFieldToForm: Record<string, keyof ApprovalValues> = {
  commission_bps: 'commission',
  agreement_ref: 'agreement',
  own_work_confirmed: 'own_work',
}

export function toApproveBody(values: ApprovalValues) {
  return { commission_bps: toBps(values.commission), agreement_ref: AGREEMENT_REF, ...(values.own_work && { own_work_confirmed: true }) }
}

export function useApprovalForm(vendor: M.VendorDetail) {
  const form = useForm<ApprovalValues>({
    resolver: zodResolver(approvalSchema(vendor.commission.rules, asksOwnWork(vendor))),
    defaultValues: { commission: rateText(waitingProposal(vendor.commission)), agreement: false, own_work: false },
    mode: 'onChange',
  })
  // A prefilled rate the rules do not allow is marked on the field, not left to a disabled button.
  const { trigger, getValues } = form
  const { max_bps, decimals } = vendor.commission.rules
  useEffect(() => {
    if (getValues('commission')) void trigger('commission')
  }, [max_bps, decimals, trigger, getValues])
  return form
}
