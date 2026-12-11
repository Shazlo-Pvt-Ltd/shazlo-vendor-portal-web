import React from "react";
import { Box, Button, Typography } from "@mui/material";
import { vendorPortalUrl } from "../config/vendorPortal";

// Replaces the old seller sign-up form and notification panel, which posted to a private LAN
// address. Seller sign-up now happens in the Vendor Portal; nothing is collected here.
const VendorPortalNotice = ({ title }) => {
  const portal = vendorPortalUrl();
  return (
    <Box
      sx={{
        minHeight: "100vh",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 2,
        p: 3,
        textAlign: "center",
        bgcolor: "#000",
        color: "#fff",
      }}
    >
      <Typography variant="h4" component="h1" sx={{ fontWeight: 800 }}>
        {title}
      </Typography>
      <Typography sx={{ maxWidth: 480, opacity: 0.8 }}>
        Seller sign-up and management now live in the Shazlo Vendor Portal.
      </Typography>
      {portal ? (
        <Button variant="contained" href={portal} sx={{ bgcolor: "#fff", color: "#000" }}>
          Go to the Vendor Portal
        </Button>
      ) : (
        <Typography variant="body2" sx={{ opacity: 0.6 }}>
          Ask the Shazlo team for the Vendor Portal address.
        </Typography>
      )}
    </Box>
  );
};

export default VendorPortalNotice;
