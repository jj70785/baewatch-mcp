/** Tool wording shared by the local MCP server and the OneDoor app. */
export const TOOLS = {
  search:
    "Search current eBay listings. Returns price, shipping, condition, format, seller feedback and a link for each; auctions also show bids and time left. Defaults to Buy It Now, best match.",
  priceCheck:
    "Market price lookup for buying and flipping decisions. Compares up to 100 current Buy It Now listings whose titles match every word, leaves out parts, accessories, broken or locked units and price outliers, and reports the median (also per condition), range and cheapest comps. It says so when the comps are weak. Pass an asking price to see where a seller's price falls. These are asking prices: eBay's public API has no sold-price data.",
  itemDetails:
    "Full details for one eBay listing: price, condition notes, item specifics, seller feedback, ship-from, shipping, returns and quantity sold. On listings with options (color, storage) it lists each option's price and stock. Use it to vet a listing before buying.",
} as const;

export const INPUTS = {
  query: "Search words, e.g. 'iPhone 13 128GB unlocked'",
  priceQuery: "The item to price. Be specific, e.g. 'Dell Latitude 7420 i7 16GB'",
  condition: "Item condition. 'Used' leaves out refurbished; 'All' includes everything",
  priceCondition: "Only compare with this condition. 'All' still leaves out for-parts listings",
  minPrice: "Minimum item price in USD, before shipping",
  maxPrice: "Maximum item price in USD, before shipping",
  sort: "Sort order. price_low sorts by price + shipping",
  buyingOption: "Listing format",
  limit: "Number of results (1-50)",
  categoryId: "eBay category id, to skip accessories. '175672' = Laptops & Netbooks, '9355' = Cell Phones & Smartphones; price_check prints the one it used",
  askingPrice: "The price someone is asking (e.g. on Facebook Marketplace), in USD",
  item: "eBay item number or listing link. A link with ?var= picks that option",
  zip: "Buyer's 5-digit US ZIP, for shipping quotes",
} as const;
