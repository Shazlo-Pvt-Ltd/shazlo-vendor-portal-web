import { describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import Product from '../models/Product.js'
import Brand from '../models/Brand.js'
import WaitlistUser from '../models/WaitlistUser.js'
import PreRegister from '../models/PreRegister.js'

const registration = () => ({ email: 'asha@example.com', name: 'Asha', ipAddress: '127.0.0.1', userAgent: 'test' })
const product = () => ({ productId: 'KS-001', name: 'Shirt', category: 'Shirts', price: 100, stock: 0, sellerId: new mongoose.Types.ObjectId() })

describe('pre-registration model validation (unmounted legacy router)', () => {
  it('normalizes identity and initializes opt-in preferences and pending state', async () => {
    const document = new PreRegister({ ...registration(), email: ' ASHA@example.com ', name: ' Asha ' })
    await expect(document.validate()).resolves.toBeUndefined()
    expect(document.toObject()).toMatchObject({ email: 'asha@example.com', name: 'Asha', status: 'pending', isNotified: false,
      interests: [], referralSource: 'other', notificationPreferences: { email: true, sms: false } })
  })

  it.each(['email', 'name', 'ipAddress', 'userAgent'])('requires %s', async (field) => {
    const input = registration()
    delete input[field]
    await expect(new PreRegister(input).validate()).rejects.toHaveProperty(`errors.${field}`)
  })

  it.each(['a', 'a'.repeat(51)])('rejects a name outside the supported length: %s', async (name) => {
    await expect(new PreRegister({ ...registration(), name }).validate()).rejects.toHaveProperty('errors.name')
  })

  it.each([2, 50])('accepts the name length boundary %i', async (length) => {
    await expect(new PreRegister({ ...registration(), name: 'a'.repeat(length) }).validate()).resolves.toBeUndefined()
  })

  it.each([
    { email: 'not-an-email' }, { phone: '01234' }, { phone: 'abc' },
    { interests: ['not-a-category'] }, { referralSource: 'unknown' }, { status: 'approved' },
  ])('rejects invalid registration fields %j', async (changes) => {
    const field = Object.keys(changes)[0] === 'interests' ? 'interests.0' : Object.keys(changes)[0]
    await expect(new PreRegister({ ...registration(), ...changes }).validate()).rejects.toMatchObject({ errors: { [field]: expect.anything() } })
  })
})

describe('product schema', () => {
  it('accepts zero stock and defaults new catalog entries to pending', async () => {
    const document = new Product(product())
    await expect(document.validate()).resolves.toBeUndefined()
    expect(document.status).toBe('pending')
    expect(document.discount).toBe(0)
    expect(document.uploadedAt).toBeInstanceOf(Date)
  })

  it.each(['productId', 'name', 'category', 'price', 'stock', 'sellerId'])('requires %s', async (field) => {
    const input = product()
    delete input[field]
    await expect(new Product(input).validate()).rejects.toHaveProperty(`errors.${field}`)
  })

  it('rejects unsupported moderation states and malformed seller IDs', async () => {
    await expect(new Product({ ...product(), status: 'live' }).validate()).rejects.toHaveProperty('errors.status')
    await expect(new Product({ ...product(), sellerId: 'invalid' }).validate()).rejects.toHaveProperty('errors.sellerId')
  })
})

// The public forms' schemas cap every text field, as a second line behind the controllers'
// checks: one request cannot store pages of text.
describe('public form schemas', () => {
  const brand = () => ({ brand_name: 'Kalki', founder_contact: 'Kiran', product_type: 'clothing', phone: '+919876543210',
    email: 'kiran@example.test', price_range: { min: 0, max: 100 } })
  const waitlist = () => ({ name: 'Asha', email: 'asha@example.test', gender: 'Female', city: 'Delhi' })

  const models = { Brand: [Brand, brand], WaitlistUser: [WaitlistUser, waitlist] }

  it.each([
    ['Brand', 'brand_name', 100], ['Brand', 'founder_contact', 254], ['Brand', 'website_or_instagram', 300],
    ['Brand', 'product_type', 100], ['Brand', 'phone', 40], ['Brand', 'email', 254],
    ['WaitlistUser', 'name', 100], ['WaitlistUser', 'gender', 50], ['WaitlistUser', 'city', 100], ['WaitlistUser', 'email', 254],
  ])('%s caps %s at %i characters', async (model, field, limit) => {
    const [Model, input] = models[model]
    const value = (length) => field === 'email' ? `${'a'.repeat(length - '@example.test'.length)}@example.test` : 'a'.repeat(length)
    await expect(new Model({ ...input(), [field]: value(limit) }).validate()).resolves.toBeUndefined()
    await expect(new Model({ ...input(), [field]: value(limit + 1) }).validate()).rejects.toHaveProperty(`errors.${field}`)
  })

  it('refuses a brand email that is not an address', async () => {
    await expect(new Brand({ ...brand(), email: 'x' }).validate()).rejects.toHaveProperty('errors.email')
  })
})
