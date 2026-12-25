import mongoose from "mongoose";
import WaitlistUser, { WAITLIST_FIELD_LIMITS } from "../models/WaitlistUser.js";
import { isValidEmail, overLongField } from "../lib/validation.js";

export const addToWaitlist = async (req, res) => {
  try {
    // Express 5 leaves req.body undefined when the request has no body.
    const { name, email, gender, city } = req.body ?? {};

    // Validate required fields
    if (!name || !email || !gender || !city) {
      return res.status(400).json({ error: "All fields are required" });
    }

    // Only strings may reach the query: an object such as {"$gt": ""} would match any record.
    if (
      typeof name !== "string" ||
      typeof email !== "string" ||
      typeof gender !== "string" ||
      typeof city !== "string"
    ) {
      return res.status(400).json({ error: "All fields must be text" });
    }

    // The schema trims before its required check, so only spaces would fail there, as a 500.
    if (![name, gender, city].every((value) => value.trim())) {
      return res.status(400).json({ error: "All fields are required" });
    }

    // Refused here rather than by the schema, so the answer is a 400 and nothing is written.
    const tooLong = overLongField({ name, gender, city }, WAITLIST_FIELD_LIMITS);
    if (tooLong) {
      const [field, limit] = tooLong;
      return res.status(400).json({ error: `${field} must be at most ${limit} characters` });
    }

    // The schema lowercases and trims on save; look up the same normalized form.
    const normalizedEmail = email.trim().toLowerCase();
    if (!isValidEmail(normalizedEmail)) {
      return res.status(400).json({ error: "Please provide a valid email address" });
    }

    // Check duplicate email. Two sign-ups with the same address can both pass this check; the
    // unique index then refuses the second insert, handled below.
    const existing = await WaitlistUser.findOne({ email: normalizedEmail });
    if (existing) {
      return res.status(200).json({
        message: "Email already added",
        alreadyAdded: true,
      });
    }

    // Create user
    try {
      await WaitlistUser.create({ name, email: normalizedEmail, gender, city });
    } catch (err) {
      // E11000: the same address was stored while this request was between the check and the
      // insert. The user is on the waitlist, so answer as for any repeat.
      if (err?.code !== 11000) throw err;
      return res.status(200).json({
        message: "Email already added",
        alreadyAdded: true,
      });
    }

    return res.status(201).json({
      message: "Successfully added to waitlist",
      alreadyAdded: false,
    });

  } catch (err) {
    // The checks above should leave nothing for the schema to refuse; if it does, the request
    // was still the client's fault.
    if (err instanceof mongoose.Error.ValidationError || err instanceof mongoose.Error.CastError) {
      return res.status(400).json({ error: "Invalid sign-up" });
    }
    console.error("Waitlist error:", err);
    return res.status(500).json({ error: "Server error" });
  }
};
