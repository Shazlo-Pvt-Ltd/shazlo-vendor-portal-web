import React from "react";
import VendorPortalNotice from "./components/VendorPortalNotice";

// The push-notification form that lived here posted to a hard-coded LAN address. It was removed
// with the seller sign-up form; sellers and admins now work in the Vendor Portal.
const CRMPanel = () => <VendorPortalNotice title="Shazlo CRM has moved" />;

export default CRMPanel;
