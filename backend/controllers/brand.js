import mongoose from "mongoose";
import Brand from "../models/Brand.js";
import { isValidEmail } from "../lib/validation.js";

// The text fields of a registration. website_or_instagram is optional.
const REQUIRED_TEXT = ["brand_name", "founder_contact", "product_type", "phone", "email"];

// A price range is two finite numbers (text such as "500" is refused, not cast), with
// 0 <= min <= max. JSON can carry Infinity as 1e400, which Number.isFinite refuses.
function isPriceRange(range) {
  if (typeof range !== "object" || range === null || Array.isArray(range)) return false;
  const { min, max } = range;
  return Number.isFinite(min) && Number.isFinite(max) && min >= 0 && min <= max;
}

export const registerBrand = async (req, res) => {
  try {
    const {
      brand_name,
      founder_contact,
      website_or_instagram,
      product_type,
      phone,
      email,
      price_range,
      // Express 5 leaves req.body undefined when the request has no body.
    } = req.body ?? {};

    if (
      !brand_name ||
      !founder_contact ||
      !product_type ||
      !phone ||
      !email ||
      // A minimum of 0 is a price, not a missing one.
      price_range === undefined ||
      price_range === null
    ) {
      return res.status(400).json({
        message: "Missing required fields",
      });
    }

    // Only strings may reach Mongoose: an object or a list makes it throw a cast error, which
    // would otherwise be logged in full and answered with a 500.
    const fields = { brand_name, founder_contact, product_type, phone, email };
    if (
      REQUIRED_TEXT.some((field) => typeof fields[field] !== "string") ||
      (website_or_instagram !== undefined && typeof website_or_instagram !== "string")
    ) {
      return res.status(400).json({ message: "All fields must be text" });
    }

    // The schema lowercases and trims on save; check the same normalized form.
    const normalizedEmail = email.trim().toLowerCase();
    if (!isValidEmail(normalizedEmail)) {
      return res.status(400).json({ message: "Please provide a valid email address" });
    }

    if (!isPriceRange(price_range)) {
      return res.status(400).json({ message: "Invalid price range" });
    }

    const brand = await Brand.create({
      brand_name,
      founder_contact,
      website_or_instagram,
      product_type,
      phone,
      email: normalizedEmail,
      price_range: { min: price_range.min, max: price_range.max },
    });

    return res.status(201).json({
      message: "Brand registered successfully",
      brand,
    });
  } catch (error) {
    // The checks above should leave nothing for the schema to refuse; if it does, the request
    // was still the client's fault.
    if (error instanceof mongoose.Error.ValidationError || error instanceof mongoose.Error.CastError) {
      return res.status(400).json({ message: "Invalid brand registration" });
    }
    console.error(error);
    return res.status(500).json({
      message: "Failed to register brand",
    });
  }
};
