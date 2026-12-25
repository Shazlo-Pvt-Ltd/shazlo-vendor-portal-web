// src/CRMPanel.jsx
import { Box, Card, CardContent, Typography } from "@mui/material";

// The send form posted to a machine on an office network (#384). There is no https service to
// send push notifications through, so the page says so instead of offering a form that cannot work.
export default function CRMPanel() {
  return (
    <Box
      sx={{
        height: "100vh",
        bgcolor: "#f4f4f4",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 2,
      }}
    >
      <Card sx={{ width: "100%", maxWidth: 500, borderRadius: 3, boxShadow: 4 }}>
        <CardContent sx={{ textAlign: "center" }}>
          <Typography variant="h5" component="h1" gutterBottom sx={{ fontWeight: "bold" }}>
            Push notifications
          </Typography>
          <Typography sx={{ color: "text.secondary" }}>Sending is not available here.</Typography>
        </CardContent>
      </Card>
    </Box>
  );
}
