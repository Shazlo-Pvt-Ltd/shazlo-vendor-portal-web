import { zodResolver } from '@hookform/resolvers/zod'
import { useForm } from 'react-hook-form'
import { z } from 'zod'
import type * as M from '../../../api/model'
import { vendorDetailCopy } from '../../../copy/vendors'
import { rateField, rateText, toBps, waitingProposal } from '../../../lib/commission'

const e = vendorDetailCopy.approval.errors
export const AGREEMENT_REF = 'signed_offline'

// vendor-api's own pattern (api/auth.py): zod's refuses addresses it takes, and then an application
// that arrived with one could never be approved.
const EMAIL = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/

// Commission is typed as a percentage (the API takes basis points), so "12.5" stays exact, and
// follows the commission rules vendor-api sends (#351). There is no default rate: the field starts
// from the brand's proposal, or empty.
export const approvalSchema = (rules: M.CommissionRules) =>
  z.object({
    commission: rateField(rules),
    owner_email: z.string().trim().min(1, e.emailRequired).regex(EMAIL, e.emailFormat),
    agreement: z.boolean().refine((v) => v, e.agreement),
  })

export type ApprovalValues = z.infer<ReturnType<typeof approvalSchema>>

// API field names on a 422, mapped to the form's own fields.
export const apiFieldToForm: Record<string, keyof ApprovalValues> = {
  commission_bps: 'commission',
  agreement_ref: 'agreement',
  owner_email: 'owner_email',
}

export function toApproveBody(values: ApprovalValues) {
  return { commission_bps: toBps(values.commission), agreement_ref: AGREEMENT_REF, owner_email: values.owner_email.trim() }
}

export function useApprovalForm(vendor: M.VendorDetail) {
  return useForm<ApprovalValues>({
    resolver: zodResolver(approvalSchema(vendor.commission.rules)),
    defaultValues: { commission: rateText(waitingProposal(vendor.commission)), owner_email: vendor.email, agreement: false },
    mode: 'onChange',
  })
}
