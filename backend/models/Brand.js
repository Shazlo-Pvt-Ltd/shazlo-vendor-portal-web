import mongoose from "mongoose";
import { isValidEmail } from "../lib/validation.js";

// The longest value each text field accepts, measured after trimming. The registration form
// (app/src/components/partner.jsx) sets no limit of its own; these leave room for any real
// brand while keeping one request from storing pages of text. controllers/brand.js checks them
// first, so the answer is a 400. The email is capped at 254 by isValidEmail.
export const BRAND_FIELD_LIMITS = Object.freeze({
  brand_name: 100,
  // "Founder's name or email ID": room for a whole email address.
  founder_contact: 254,
  website_or_instagram: 300,
  product_type: 100,
  // An international number with spaces, brackets and an extension.
  phone: 40,
});

const brandSchema = new mongoose.Schema(
  {
    brand_name: {
      type: String,
      required: true,
      trim: true,
      maxlength: BRAND_FIELD_LIMITS.brand_name,
    },

    founder_contact: {
      type: String,
      required: true,
      trim: true,
      maxlength: BRAND_FIELD_LIMITS.founder_contact,
    },

    website_or_instagram: {
      type: String,
      trim: true,
      maxlength: BRAND_FIELD_LIMITS.website_or_instagram,
    },

    product_type: {
      type: String,
      required: true,
      trim: true,
      maxlength: BRAND_FIELD_LIMITS.product_type,
    },

    phone: {
      type: String,
      required: true,
      trim: true,
      maxlength: BRAND_FIELD_LIMITS.phone,
    },

    email: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      validate: {
        // Linear-time check with a length cap (see lib/validation.js).
        validator: isValidEmail,
        message: "Please enter a valid email address",
      },
    },

    price_range: {
      min: { type: Number, required: true },
      max: { type: Number, required: true },
    },

    status: {
      type: String,
      default: "pending", // pending | approved | rejected
    },
  },
  { timestamps: true }
);

// Not unique: brands registered before repeat registrations were refused may share an address,
// and building a unique index over them would fail. controllers/brand.js refuses a repeat instead.
brandSchema.index({ email: 1 });

const Brand = mongoose.model("Brand", brandSchema);
export default Brand;
