import type { Metadata } from "next";
import localFont from "next/font/local";
import "./globals.css";

// Self-hosted (latin subset): next/font/google fetches at build time, and Google
// intermittently returns font URLs that Turbopack cannot parse, failing the build.

// Body / UI — highly legible modern grotesque.
const inter = localFont({
  variable: "--font-inter",
  src: "./fonts/inter.woff2",
  weight: "400 700",
});

// Display — expressive contemporary grotesque for headlines.
const bricolage = localFont({
  variable: "--font-bricolage",
  src: "./fonts/bricolage-grotesque.woff2",
  weight: "400 800",
});

// Code / labels.
const dmMono = localFont({
  variable: "--font-dm-mono",
  src: [
    { path: "./fonts/dm-mono-400.woff2", weight: "400" },
    { path: "./fonts/dm-mono-500.woff2", weight: "500" },
  ],
});

export const metadata: Metadata = {
  title: "Soroban Studio — Visual development for Stellar & Soroban",
  description:
    "A visual development environment for building Stellar & Soroban apps with drag-and-drop workflows and AI-assisted generation. Export production-ready code.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`${inter.variable} ${bricolage.variable} ${dmMono.variable} h-full antialiased`}
    >
      <body className="min-h-full">{children}</body>
    </html>
  );
}
