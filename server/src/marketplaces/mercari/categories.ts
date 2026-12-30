/**
 * Mercari's categories, two levels deep, as its own form for a new listing names them. There is a third
 * level, but every second one can be picked by itself ("All Bedding" in the form), so these always do.
 */
export const MERCARI_CATEGORIES: Readonly<Record<string, readonly string[]>> = {
  Women: [
    'Dresses', 'Tops & blouses', 'Sweaters', 'Jeans', 'Pants', 'Skirts', 'Coats & jackets', 'Suits & blazers', 'Athletic apparel', 'Swimwear',
    "Women's handbags", "Women's accessories", 'Jewelry', 'Maternity', 'Shoes', 'Underwear', 'Shorts', 'Sleepwear & robes', 'Kimono / Yukata',
    'School Uniform', 'Other',
  ],
  Men: [
    'Tops', 'Sweats & hoodies', 'Sweaters', 'Jeans', 'Pants', 'Shorts', 'Coats & jackets', 'Blazers & sport coats', 'Suits', 'Athletic apparel',
    'Swimwear', "Men's accessories", 'Shoes', 'Jewelry', 'Kimono / Yukata', 'School Uniform', 'Other',
  ],
  Kids: [
    'Girls accessories', 'Girls bottoms', 'Girls coats & jackets', 'Girls dresses', 'Girls one-pieces', 'Girls shoes', 'Girls swimwear',
    'Girls tops & t-shirts', 'Girls other', 'Boys accessories', 'Boys bottoms', 'Boys coats & jackets', 'Boys one-pieces', 'Boys swimwear',
    'Boys shoes', 'Boys tops & t-shirts', 'Boys other', 'Bathing & skin care', 'Car seats & accessories', 'Diapering', 'Feeding', 'Gear',
    'Health & baby care', 'Nursery', 'Potty training', 'Pregnancy & maternity', 'Safety', 'Strollers', 'Other',
  ],
  Home: [
    "Kids' home store", 'Kitchen Bakeware', 'Kitchen Coffee & Espresso Makers', 'Kitchen Cookware', 'Kitchen Dinnerware', 'Kitchen Serveware',
    'Kitchen & Table Linens', 'Kitchen Utensils', 'Kitchen Small Appliances', 'Kitchen Storage', 'Kitchen Bar & Wine Accessories',
    'Bedroom Furniture', 'Kitchen Furniture', 'Home Office Furniture', 'Living Room Furniture', 'Bathroom Furniture', 'Furniture Hardware & Parts',
    'Kitchen Cutlery', 'Kitchen Baking & Cake Accessories', 'Kitchen Barware', 'Kitchen Drinkware', 'Kitchen Flatware', 'Kitchen Gadgets & Tools',
    'Kitchen Tea & Accessories', 'Kitchen & dining', 'Other Furniture', 'Bedding', 'Bath', 'Furniture', 'Home decor', 'Artwork', 'Seasonal decor',
    'Home appliances', 'Party Supplies', 'Storage & organization', 'Cleaning supplies', 'Other',
  ],
  'Vintage & collectibles': [
    'Jewelry', 'Clothing', 'Home decor', 'Accessories', 'Housewares', 'Supplies', 'Antique', 'Paper ephemera', 'Serving', 'Bags and purses',
    'Electronics', 'Furniture', 'Collectible Coins', 'Collectible Paper Money', 'Collectible Postage', 'Other',
  ],
  Beauty: ['Bath & body', 'Fragrance', 'Hair care', 'Makeup', 'Skin care', 'Tools & accessories', 'Beauty Tech', 'Other'],
  Electronics: [
    'Cameras & photography', 'Computers & Laptops', 'Cell phones & accessories', 'TV & Video', 'Video games & consoles', 'Car audio, video & gps',
    'Media', 'Computer Components & Parts', 'Video Game Merchandise', 'Wearables', 'Smart Home & Security', 'Home Audio',
    'Headphones & MP3 Players', 'Tablets & E-readers', 'Drones', 'Virtual Reality', 'Wellness Tech', 'Other',
  ],
  'Sports & outdoors': [
    'Team sports', 'Exercise', 'Footwear', 'Apparel', 'Golf', 'Outdoors', 'Fan shop', 'Basketball Equipment', 'Fishing Gear', 'Snowboarding Gear',
    'Skateboard Gear', 'Baseball Equipment', 'Yoga Equipment', 'Camping Equipment', 'Ski Gear', 'Cycling Equipment', 'Soccer Equipment', 'Other',
  ],
  Handmade: [
    'Housewares', 'Woodworking', 'Ceramics and pottery', 'Glass', 'Weddings', 'Holidays', 'Children', 'Needlecraft', 'Geekery', 'Paper goods',
    'Candles', 'Patterns', 'Crochet', 'Furniture', 'Quilts', 'Accessories', 'Pets', 'Knitting', 'Bags and purses', 'Jewelry', 'Books and zines',
    'Clothing', 'Music', 'Other',
  ],
  Other: ['Daily & travel items', 'Automotive', 'Office Supplies', 'Musical instruments', 'Travel & Luggage', 'Automotive Oils & Fluids', 'Other'],
  'Arts & Crafts': [
    'Photography', 'Handmade Paintings', 'Mixed media', 'Sculptures', 'Illustration', 'Collages', 'Drawing Supplies', 'Fiber art', 'Printmaking',
    'Aceo', 'Paint', 'Native American Arts & Crafts', 'Art Paper & Surfaces', 'Art Pencils', 'Art Studio Furniture', 'Ink & Calligraphy',
    'Paint Accessories', 'Paint Brushes', 'Pastels', 'Mediums & Varnishes', 'Resin Art Supplies', 'Stamping & Embossing', 'Other Arts & Crafts',
  ],
  Books: ['Magazines', 'Fiction Books', 'Nonfiction Books', 'Reference Books', 'Other Books'],
  'Pet Supplies': ['Aquariums & Fish Supplies', 'Bird Supplies', 'Cat Supplies', 'Dog Supplies', 'Reptile Supplies', 'Others'],
  'Toys & Collectibles': [
    'Action Figures & Accessories', 'Dolls & Accessories', 'Collectibles & Hobbies', 'Building Toys', 'Electronics for Kids', 'Games & Puzzles',
    'Sports & Outdoor Play', 'Remote Control Toys & Vehicles', 'Stuffed Animals & Plush', 'Arts & Crafts', 'Baby & Toddler Toys',
    'Learning & Education Toys', 'Dress Up & Pretend Play', 'Novelty & Gag Toys', 'Trading Cards', 'Vintage & Antique Toys',
    'Vintage & Antique Collectibles', 'Handmade Toys', 'Handmade Dolls & Miniatures', 'Sports Trading Cards', 'Photocards', 'Music Memorabilia',
    'Blind Box & Designer Toys', 'Other',
  ],
  'Garden & Outdoor': [
    'Garden Decor', 'Garden Hand Tools & Equipment', 'Garden Protective Gear', 'Garden Structures & Shades', 'Outdoor Heating & Cooking',
    'Outdoor Power Equipment', 'Outdoor Waste & Composting', 'Patio Furniture', 'Planting Accessories', 'Live Plants', 'Pool Equipment',
    'Sauna & Hot Tub Equipment', 'Watering Equipment',
  ],
  Office: [
    'School Supplies', 'Ink & Toner', 'Paper', 'Writing Supplies', 'Office Electronics', 'Desk Organization', 'Shipping Supplies', 'Folders & Filing',
    'Notebooks & Writing Pads', 'Tapes & Adhesives', 'Markers', 'Pens',
  ],
  Tools: [
    'Air Tools', 'Chains & Ropes', 'Cutting Tools', 'Electrical Tools', 'Fastening Tools', 'Hammers', 'Hand Tools', 'Measuring & Layout', 'Pliers',
    'Power Tools', 'Power Tool Accessories', 'Safety Gear', 'Saws', 'Saw Accessories', 'Screwdrivers', 'Tie Downs', 'Tools Storage',
    'Welding Equipment', 'Wrenches',
  ],
};

/** The way Mercari writes a category out: "Home > Bedding". */
export const SEPARATOR = ' > ';

/** Every category, written out. */
export const MERCARI_CATEGORY_PATHS: readonly string[] = Object.entries(MERCARI_CATEGORIES).flatMap(([top, second]) => second.map((name) => `${top}${SEPARATOR}${name}`));

export const MERCARI_CONDITIONS = ['New', 'Like new', 'Good', 'Fair', 'Poor'] as const;
