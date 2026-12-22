import mongoose from "mongoose";
import Brand, { BRAND_FIELD_LIMITS } from "../models/Brand.js";
import { isValidEmail, overLongField } from "../lib/validation.js";

// The text fields of a registration. website_or_instagram is optional.
const REQUIRED_TEXT = ["brand_name", "founder_contact", "product_type", "phone", "email"];

// A price range is two finite numbers (text such as "500" is refused, not cast), with
// 0 <= min <= max. JSON can carry Infinity as 1e400, which Number.isFinite refuses.
function isPriceRange(range) {
  if (typeof range !== "object" || range === null || Array.isArray(range)) return false;
  const { min, max } = range;
  return Number.isFinite(min) && Number.isFinite(max) && min >= 0 && min <= max;
}

// Registrations in progress, by normalized email. Brand.email has no unique index (brands
// registered before repeats were refused may share an address, so building one could fail), so
// the check for an existing brand and the insert are not atomic in the database. Identical
// submissions that arrive together (a double click, a retried request) are queued here instead,
// each one checking only after the one before it has been stored. Like the rate limits, this
// holds within one process.
const inProgress = new Map();

async function oneAtATime(key, task) {
  const previous = inProgress.get(key) ?? Promise.resolve();
  const current = previous.then(task);
  const settled = current.catch(() => {});
  inProgress.set(key, settled);
  try {
    return await current;
  } finally {
    if (inProgress.get(key) === settled) inProgress.delete(key);
  }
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

    // The schema trims before its required check: only spaces are missing too.
    if (REQUIRED_TEXT.some((field) => !fields[field].trim())) {
      return res.status(400).json({ message: "Missing required fields" });
    }

    // Refused here rather than by the schema, so the answer is a 400 and nothing is written.
    const tooLong = overLongField(
      { brand_name, founder_contact, website_or_instagram, product_type, phone },
      BRAND_FIELD_LIMITS
    );
    if (tooLong) {
      const [field, limit] = tooLong;
      return res.status(400).json({ message: `${field} must be at most ${limit} characters` });
    }

    // The schema lowercases and trims on save; check the same normalized form.
    const normalizedEmail = email.trim().toLowerCase();
    if (!isValidEmail(normalizedEmail)) {
      return res.status(400).json({ message: "Please provide a valid email address" });
    }

    if (!isPriceRange(price_range)) {
      return res.status(400).json({ message: "Invalid price range" });
    }

    const brand = await oneAtATime(normalizedEmail, async () => {
      if (await Brand.exists({ email: normalizedEmail })) return null;
      return Brand.create({
        brand_name,
        founder_contact,
        website_or_instagram,
        product_type,
        phone,
        email: normalizedEmail,
        price_range: { min: price_range.min, max: price_range.max },
      });
    });

    // The first registration is kept and this one is not stored, so it must not look like a
    // success: a correction sent through the form again (a new phone number) would be lost
    // without the sender knowing. 409 lets the form say so. Like the waitlist's repeat answer,
    // this tells anyone whether an address is registered, but nothing else about that brand.
    if (!brand) {
      return res.status(409).json({
        message: "This email is already registered",
        alreadyRegistered: true,
      });
    }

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
