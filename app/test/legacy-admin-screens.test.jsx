import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { configureStore } from '@reduxjs/toolkit'
import { Provider } from 'react-redux'
import * as XLSX from 'xlsx'
import axios from 'axios'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import reducer, { setLogin } from '../src/state'
import AdminPortal from '../src/AdminPortal'
import CatalogUpload from '../src/components/CatalogUpload'

// The old admin and seller screens call the legacy backend through axios; these tests check the
// requests they build against what backend/routes/admin.js and upload.js accept.
vi.mock('axios', () => ({ default: { get: vi.fn(), put: vi.fn(), post: vi.fn() } }))

const SELLER_ID = '507f1f77bcf86cd799439011'
const PRODUCT_ID = '507f191e810c19729de860ea'

beforeEach(() => {
  vi.stubEnv('VITE_ADMIN_API_URL', 'https://admin.example.test')
  // restoreMocks does not reset the module mock's functions between tests.
  for (const method of [axios.get, axios.put, axios.post]) method.mockReset()
  vi.spyOn(window, 'alert').mockImplementation(() => {})
})

describe('admin portal (legacy, LEGACY_ADMIN_ENABLED only)', () => {
  beforeEach(() => {
    axios.get.mockImplementation(async (url) => url.endsWith('/sellers')
      ? { data: { sellers: [{ _id: SELLER_ID, name: 'Kalki', email: 'kiran@example.test' }] } }
      : { data: { products: [{ _id: PRODUCT_ID, productId: 'KS-001', name: 'Shirt', status: 'pending', sellerId: { _id: SELLER_ID } }] } })
    axios.put.mockResolvedValue({ data: {} })
  })

  it('approves without a made-up approver id, which the backend refuses', async () => {
    render(<AdminPortal />)
    fireEvent.click(await screen.findByTitle('Approve'))
    await waitFor(() => expect(axios.put).toHaveBeenCalledOnce())
    const [url, body] = axios.put.mock.calls[0]
    expect(url).toBe(`https://admin.example.test/api/admin/products/${PRODUCT_ID}/approve`)
    expect(body).toBeUndefined()
    expect(await screen.findByText('Product approved successfully!')).toBeTruthy()
  })
})

// The template the screen downloads when no category is picked, with its sample row filled in.
const HEADERS = [
  'Product ID', 'Product Name', 'Category', 'Subcategory', 'Brand', 'Description', 'Price (₹)', 'Discount (%)',
  'Stock Qty', 'Color', 'Size', 'Material', 'Gender', 'Image URL 1', 'Image URL 2', 'Image URL 3', 'Weight (g)',
  'Returnable (Yes/No)',
]
const ROW = ['SHZ001', 'Sample Product', 'Shirts', 'Casual', 'Kalki', 'Cotton shirt', 1299, 10, 25, 'Red', 'M', 'Cotton', 'Men', 'link', 'link', 'link', 350, 'Yes']

function workbook() {
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([HEADERS, ROW]), 'Template')
  return new File([XLSX.write(book, { type: 'array', bookType: 'xlsx' })], 'catalog.xlsx')
}

function renderCatalogUpload(user) {
  const store = configureStore({ reducer })
  if (user) store.dispatch(setLogin({ user }))
  const view = render(<Provider store={store}><CatalogUpload /></Provider>)
  fireEvent.change(view.container.querySelector('input[accept=".xlsx,.csv"]'), { target: { files: [workbook()] } })
  fireEvent.change(view.container.querySelector('input[accept="image/*"]'), {
    target: { files: [new File(['png'], 'front.png', { type: 'image/png' })] },
  })
  return view
}

describe('legacy admin screens without VITE_ADMIN_API_URL', () => {
  it('load nothing and say so', async () => {
    vi.stubEnv('VITE_ADMIN_API_URL', '')
    render(<AdminPortal />)
    expect(await screen.findByText('Failed to load data')).toBeTruthy()
    expect(axios.get).not.toHaveBeenCalled()
  })

  it('upload nothing and say why', async () => {
    vi.stubEnv('VITE_ADMIN_API_URL', '')
    renderCatalogUpload({ _id: SELLER_ID, brand_name: 'Kalki' })
    fireEvent.click(screen.getByRole('button', { name: 'Submit for Review' }))
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith(expect.stringMatching(/VITE_ADMIN_API_URL/)))
    expect(axios.post).not.toHaveBeenCalled()
  })
})

describe('catalog upload (legacy seller screen)', () => {
  it('sends the signed-in seller with the products', async () => {
    axios.post.mockImplementation(async (url) => url.endsWith('/images')
      ? { data: { urls: ['https://images.example.test/front.png'] } }
      : { data: { message: 'Products uploaded successfully' } })
    renderCatalogUpload({ _id: SELLER_ID, brand_name: 'Kalki' })
    fireEvent.click(screen.getByRole('button', { name: 'Submit for Review' }))
    await waitFor(() => expect(axios.post).toHaveBeenCalledTimes(2))
    const [url, body] = axios.post.mock.calls[1]
    expect(url).toBe('https://admin.example.test/api/upload/products')
    expect(body).toEqual({
      sellerId: SELLER_ID,
      products: [{
        productId: 'SHZ001', name: 'Sample Product', category: 'Shirts', subcategory: 'Casual', brand: 'Kalki',
        description: 'Cotton shirt', price: 1299, discount: 10, stock: 25, color: 'Red', size: 'M', material: 'Cotton',
        gender: 'Men', imageUrl1: 'https://images.example.test/front.png', imageUrl2: 'link', imageUrl3: 'link',
        weight: 350, returnable: 'Yes',
      }],
    })
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith(expect.stringMatching(/^Uploaded 1 products successfully/)))
  })

  it('reads the seller id under either name the sign-in may have stored it', async () => {
    axios.post.mockResolvedValue({ data: { urls: [] } })
    renderCatalogUpload({ id: SELLER_ID, brand_name: 'Kalki' })
    fireEvent.click(screen.getByRole('button', { name: 'Submit for Review' }))
    await waitFor(() => expect(axios.post).toHaveBeenCalledTimes(2))
    expect(axios.post.mock.calls[1][1].sellerId).toBe(SELLER_ID)
  })

  it.each([
    ['no seller is signed in', null],
    ['the seller has no id', { brand_name: 'Kalki' }],
    ['the seller id is not one the backend accepts', { _id: 'seller-1' }],
  ])('uploads no images when %s', async (_label, user) => {
    renderCatalogUpload(user)
    fireEvent.click(screen.getByRole('button', { name: 'Submit for Review' }))
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith(expect.stringMatching(/sign in/i)))
    expect(axios.post).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Submit for Review' }).disabled).toBe(false)
  })
})
