import React from "react";
import { ThemeProvider } from "@mui/material/styles";
import { CssBaseline, GlobalStyles, useMediaQuery } from "@mui/material";
import { BrowserRouter as Router, Routes, Route, Navigate } from "react-router-dom";

import theme from "./theme";

import ContactPage from "./Contact";
import Landing from "./Landing";
import Home from "./Home";
import SellerPortal from "./SellerPortal";
import LandingDesk from "./HomeDesktop";
import HomeAlt from "./Home_alt";
import RegisterBrand from "./components/partner";
import AnotherHome from "./AnotherHome";
import AnotherHomeOptimized from "./AnotherHomeOptimized";
import afterAlpha_Home from "./Home_afteralphalaunch";
import { Analytics } from "@vercel/analytics/react";
import CRMPanel from "./CRMPanel";
import Waitlist from "./Waitlist";
import Privacy from "./Privacy";
import Terms from "./Terms";
import DeleteAccountFAQ from "./FAQ";
import Alpha_Home from "./Home_afteralphalaunch";
import AdminPortal from "./AdminPortal";
import SwipePage from "./swipePage";
import ShadowUserLoader from "./ShadowUserLoader";
import Home_V2 from "./Home_v2";

function App() {
  const subdomain = window.location.hostname.split(".")[0];
  const isMobile = useMediaQuery(theme.breakpoints.down("sm"));

  const globalStyles = (
    <GlobalStyles
      styles={`
      @font-face {
        font-family: 'Voyage';
        src: url('/voyage-regular.otf') format('opentype');
        font-weight: normal;
        font-style: normal;
      }
    `}
    />
  );
  return (
    <ThemeProvider theme={theme}>
      <CssBaseline />
      {globalStyles}
      <Router>
        <Routes>
          {subdomain === "seller" ? (
            // Whatever an earlier visit stored, and at every path: sellers are served by the portal.
            <Route path="*" element={<SellerPortal />} />
          ) : subdomain === "crm" ? (
            <>
              {/* ✅ CRM subdomain routes */}
              <Route path="/" element={<CRMPanel />} />
              <Route path="/dashboard" element={<CRMPanel />} />
              {/* Its API has no sign-in: only a dev server has the screen, a production build leaves it out. */}
              {import.meta.env.DEV && <Route path="/admin" element={<AdminPortal />} />}
              <Route path="*" element={<Navigate to="/" replace />} />
            </>
          ) : (
            <>
              {/* Default public routes */}
              <Route path="/" element={<Home_V2 />} />
              <Route
  path="/swipe"
  element={<ShadowUserLoader />}
/>  
              <Route path="/home_v2" element={< Home_V2 />} />
              <Route path="/alternate_home" element={< AnotherHomeOptimized />} />
              <Route path="/waitlist" element={<Waitlist />} />
              <Route path="/privacy" element={<Privacy />} />
              <Route path="/terms-of-service" element={<Terms />} />
              <Route path="/contact" element={<ContactPage />} />
              <Route path="/faq" element={<DeleteAccountFAQ />} />
              <Route path="/partner" element={<RegisterBrand />}></Route>
              {/* Any other address, such as a shared link to a file that is gone, shows the home page. */}
              <Route path="*" element={<Navigate to="/" replace />} />
            </>
          )}
        </Routes>
      </Router>
      <Analytics />
    </ThemeProvider>
  );
}

export default App;
