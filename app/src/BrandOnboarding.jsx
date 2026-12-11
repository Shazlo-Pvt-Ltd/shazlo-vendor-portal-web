import React from "react";
import VendorPortalNotice from "./components/VendorPortalNotice";

// The seller sign-up form that lived here posted passwords to a hard-coded LAN address. Seller
// sign-up now happens in the Vendor Portal, so this page only points there.
const BrandOnboarding = () => <VendorPortalNotice title="Sell on Shazlo" />;

export default BrandOnboarding;
