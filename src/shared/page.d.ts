/** A page's module imported as the page, bundled into one HTML file with everything it imports (`./view.tsx?page`, scripts/page.ts). */
declare module "*?page" {
  const html: string;
  export default html;
}
