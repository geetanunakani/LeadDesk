import "./globals.css";

export const metadata = { title: "LeadDesk", description: "Small lead manager" };

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <head><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,600;12..96,700&family=Figtree:wght@400;500;600;700&display=swap" /></head>
      <body>{children}</body>
    </html>
  );
}
