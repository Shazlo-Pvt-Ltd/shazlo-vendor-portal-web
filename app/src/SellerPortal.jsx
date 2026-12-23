import { Box, Button, Paper, Typography } from "@mui/material";

import logo from "./assets/3.png";
import { portalUrl } from "./config/portalUrl";

// The root of the seller.* subdomain. Seller accounts are created and used in the Vendor Portal,
// so this page only sends people there.
export default function SellerPortal() {
  return (
    <Box
      sx={{
        minHeight: "100vh",
        display: "flex",
        justifyContent: "center",
        alignItems: "center",
        p: 2,
        background: "linear-gradient(135deg, #000000 0%, #1a1a1a 50%, #000000 100%)",
      }}
    >
      <Paper
        elevation={0}
        sx={{
          width: "100%",
          maxWidth: 480,
          px: { xs: 3, sm: 5 },
          py: 6,
          textAlign: "center",
          background: "rgba(255, 255, 255, 0.05)",
          border: "1px solid rgba(255, 255, 255, 0.1)",
          borderRadius: "24px",
          boxShadow: "0 20px 60px rgba(0, 0, 0, 0.3)",
        }}
      >
        <Box component="img" src={logo} alt="Shazlo" sx={{ width: 100, height: "auto", mb: 4 }} />
        <Typography
          variant="h4"
          component="h1"
          sx={{ color: "white", fontWeight: 800, fontSize: { xs: "1.75rem", sm: "2.125rem" }, mb: 1 }}
        >
          Sell on Shazlo
        </Typography>
        <Typography sx={{ color: "rgba(255, 255, 255, 0.7)", mb: 5 }}>
          Seller accounts are in the Vendor Portal.
        </Typography>
        <Button
          href={portalUrl()}
          variant="contained"
          fullWidth
          sx={{
            py: 2,
            borderRadius: "16px",
            fontSize: 16,
            fontWeight: 700,
            textTransform: "none",
            color: "#000000",
            background: "#ffffff",
            "&:hover": { background: "#f0f0f0" },
          }}
        >
          Open Vendor Portal
        </Button>
      </Paper>
    </Box>
  );
}
