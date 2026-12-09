import mongoose from "mongoose";

// The longest value each text field accepts, measured after trimming. The waitlist form
// (app/src/components/SceneWaitlistForm.jsx) sets no limit of its own and offers three genders,
// the longest "Prefer not to say"; these leave room for any real answer while keeping one request
// from storing pages of text. controllers/waitlist.js checks them first, so the answer is a 400.
export const WAITLIST_FIELD_LIMITS = Object.freeze({ name: 100, gender: 50, city: 100 });

const waitlistUserSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: WAITLIST_FIELD_LIMITS.name,
    },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      // RFC 5321 (see lib/validation.js).
      maxlength: 254,
    },
    gender: {
      type: String,
      required: true,
      trim: true,
      maxlength: WAITLIST_FIELD_LIMITS.gender,
    },
    city: {
      type: String,
      required: true,
      trim: true,
      maxlength: WAITLIST_FIELD_LIMITS.city,
    },
  },
  { timestamps: true }
);

// Ensure unique email index exists
waitlistUserSchema.index({ email: 1 }, { unique: true });

const WaitlistUser = mongoose.model("WaitlistUser", waitlistUserSchema);

export default WaitlistUser;
