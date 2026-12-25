/** Made-up items for a dev instance: some of everything the app treats differently. */
export interface Sample {
  title: string;
  description?: string;
  priceCents?: number;
  costCents?: number;
  quantity?: number;
  condition?: string;
  brand?: string;
  size?: string;
  category?: string;
  tags?: string[];
  status?: 'draft' | 'sold';
  /** Drawn on a 100 x 100 canvas. None: the item has no photo. */
  photo?: { background: string; drawing: string; blurry?: boolean };
}

export const SAMPLES: Sample[] = [
  {
    // The stand-in for Facebook has a listing much like this one, so an import asks about it.
    title: 'Pendleton wool blanket, twin',
    description: 'Heavy wool, striped. No holes or stains.',
    priceCents: 6500,
    costCents: 1200,
    condition: 'Used - Good',
    brand: 'Pendleton',
    size: 'Twin',
    category: 'Household',
    tags: ['Shelf A'],
    photo: {
      background: '#dfe6da',
      drawing:
        '<rect x="18" y="24" width="64" height="54" rx="3" fill="#b5402c"/><path d="M18 36h64M18 66h64" stroke="#f3e3b3" stroke-width="6"/><path d="M18 51h64" stroke="#1f3f46" stroke-width="9"/>',
    },
  },
  {
    title: 'Brass desk lamp',
    description: 'Works. Bulb included. 15 inches tall.',
    priceCents: 2800,
    costCents: 600,
    condition: 'Used - Good',
    category: 'Household',
    tags: ['Shelf A'],
    photo: {
      background: '#e9e1d2',
      drawing:
        '<path d="M50 40v38" stroke="#a57a1c" stroke-width="4"/><path d="M34 42l8-20h16l8 20z" fill="#c99a2e"/><ellipse cx="50" cy="80" rx="17" ry="5" fill="#a57a1c"/>',
    },
  },
  {
    // The next two look alike on purpose.
    title: 'Blue stoneware mug',
    description: 'Hand thrown, holds 12 oz.',
    priceCents: 1400,
    condition: 'Used - Like New',
    category: 'Household',
    photo: {
      background: '#f0ebe3',
      drawing:
        '<rect x="28" y="34" width="36" height="40" rx="5" fill="#2f5d8c"/><path d="M64 42h6a9 9 0 0 1 0 22h-6" fill="none" stroke="#2f5d8c" stroke-width="6"/><path d="M28 46h36" stroke="#9cc1de" stroke-width="4"/>',
    },
  },
  {
    title: 'Blue stoneware mug',
    description: 'Added twice by mistake.',
    priceCents: 1400,
    condition: 'Used - Like New',
    category: 'Household',
    photo: {
      background: '#f0ebe3',
      drawing:
        '<rect x="28" y="34" width="36" height="40" rx="5" fill="#2f5d8c"/><path d="M64 42h6a9 9 0 0 1 0 22h-6" fill="none" stroke="#2f5d8c" stroke-width="6"/><path d="M28 46h36" stroke="#9cc1de" stroke-width="4"/>',
    },
  },
  {
    title: "Women's rain jacket, size M",
    description: 'Hooded, packs into its own pocket.',
    priceCents: 3950,
    costCents: 800,
    condition: 'New with tags',
    size: 'M',
    category: "Women's clothing & shoes",
    tags: ['Rack 2', 'Spring'],
    photo: {
      background: '#e4ebef',
      drawing:
        '<path d="M36 26h28l16 12-8 14-6-4v32H34V48l-6 4-8-14z" fill="#e0a51b"/><path d="M50 26v54" stroke="#8a620b" stroke-width="2"/><path d="M40 26a10 9 0 0 0 20 0z" fill="#8a620b"/>',
    },
  },
  {
    title: 'Taper candles, box of 6',
    description: 'Unscented, 10 inches. Four boxes, sold one at a time.',
    priceCents: 900,
    quantity: 4,
    condition: 'New',
    category: 'Household',
    photo: {
      background: '#2f4a3c',
      drawing:
        '<path d="M26 40v38M42 34v44M58 40v38M74 34v44" stroke="#f5ecd7" stroke-width="8"/><g fill="#f2b134"><circle cx="26" cy="32" r="4"/><circle cx="42" cy="26" r="4"/><circle cx="58" cy="32" r="4"/><circle cx="74" cy="26" r="4"/></g>',
    },
  },
  {
    title: 'Wooden train set',
    description: 'All pieces there, one wheel is loose.',
    priceCents: 2200,
    condition: 'Used - Fair',
    category: 'Toys & Games',
    tags: ['Shelf B'],
    photo: {
      background: '#f4e8cf',
      drawing:
        '<rect x="20" y="48" width="30" height="20" fill="#c23b2a"/><rect x="54" y="40" width="26" height="28" fill="#2c6e49"/><rect x="60" y="26" width="7" height="14" fill="#333"/><g fill="#333"><circle cx="28" cy="72" r="6"/><circle cx="43" cy="72" r="6"/><circle cx="61" cy="72" r="6"/><circle cx="74" cy="72" r="6"/></g>',
    },
  },
  {
    title: 'Framed print of a lighthouse',
    description: 'The photo is out of focus on purpose, to try the photo check.',
    priceCents: 1800,
    condition: 'Used - Good',
    category: 'Household',
    photo: {
      background: '#d9e4e8',
      blurry: true,
      drawing:
        '<rect x="20" y="16" width="60" height="68" fill="#6b4a2b"/><rect x="26" y="22" width="48" height="56" fill="#8fc1d4"/><path d="M45 70l3-34h6l3 34z" fill="#fff"/>',
    },
  },
  { title: 'Box of old postcards', description: 'No photo yet.', priceCents: 1000, condition: 'Used - Good', category: 'Antiques & Collectibles' },
  {
    title: 'Cast iron skillet, 10 inch',
    status: 'draft',
    condition: 'Used - Good',
    category: 'Household',
    photo: { background: '#ece7de', drawing: '<circle cx="42" cy="50" r="26" fill="#26282a"/><circle cx="42" cy="50" r="20" fill="#3a3d40"/><rect x="66" y="46" width="24" height="8" rx="4" fill="#26282a"/>' },
  },
  {
    title: 'Hardcover cookbook',
    priceCents: 1200,
    costCents: 200,
    status: 'sold',
    condition: 'Used - Good',
    category: 'Books, Movies & Music',
    photo: { background: '#e6ddea', drawing: '<rect x="28" y="20" width="46" height="60" rx="2" fill="#7a2e4a"/><rect x="28" y="20" width="7" height="60" fill="#5a1f36"/><circle cx="54" cy="46" r="11" fill="#f0c9a0"/>' },
  },
];
