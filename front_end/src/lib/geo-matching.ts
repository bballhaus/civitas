// California geographic hierarchy + Haversine radius matching for matching-v2.
//
// Resolves California cities, counties, metro regions, and statewide work areas
// so a contractor who serves "Santa Clara County", "Bay Area", or "San Jose
// (50 mi radius)" accurately matches RFPs in Sunnyvale, Palo Alto, or Fremont.

export interface GeoWorkArea {
  kind: string; // 'state' | 'county' | 'city' | 'radius' | 'region'
  name: string;
  isHard: boolean;
  radiusMiles: number | null;
}

export interface GeoMatchResult {
  matched: boolean;
  strength: "exact" | "county" | "region" | "radius" | "state" | "nearby" | "none";
  score: number; // 0..1
  matchedArea?: GeoWorkArea;
  distanceMiles?: number;
  detail: string;
}

interface Coord {
  lat: number;
  lng: number;
}

interface CountyInfo {
  name: string; // canonical lowercase without "county"
  display: string;
  regions: string[];
  coord: Coord;
}

const COUNTIES: CountyInfo[] = [
  // Bay Area
  { name: "alameda", display: "Alameda County", regions: ["bay area", "northern california"], coord: { lat: 37.65, lng: -121.9 } },
  { name: "contra costa", display: "Contra Costa County", regions: ["bay area", "northern california"], coord: { lat: 37.92, lng: -121.95 } },
  { name: "marin", display: "Marin County", regions: ["bay area", "north bay", "northern california"], coord: { lat: 38.05, lng: -122.74 } },
  { name: "napa", display: "Napa County", regions: ["bay area", "north bay", "northern california"], coord: { lat: 38.5, lng: -122.33 } },
  { name: "san francisco", display: "San Francisco County", regions: ["bay area", "northern california"], coord: { lat: 37.77, lng: -122.42 } },
  { name: "san mateo", display: "San Mateo County", regions: ["bay area", "peninsula", "silicon valley", "northern california"], coord: { lat: 37.43, lng: -122.33 } },
  { name: "santa clara", display: "Santa Clara County", regions: ["bay area", "silicon valley", "south bay", "northern california"], coord: { lat: 37.23, lng: -121.7 } },
  { name: "solano", display: "Solano County", regions: ["bay area", "north bay", "northern california"], coord: { lat: 38.27, lng: -121.93 } },
  { name: "sonoma", display: "Sonoma County", regions: ["bay area", "north bay", "northern california"], coord: { lat: 38.52, lng: -122.88 } },
  // Greater Los Angeles & Orange County
  { name: "los angeles", display: "Los Angeles County", regions: ["greater los angeles", "los angeles metro", "southern california", "socal"], coord: { lat: 34.05, lng: -118.24 } },
  { name: "orange", display: "Orange County", regions: ["greater los angeles", "southern california", "socal"], coord: { lat: 33.71, lng: -117.78 } },
  { name: "ventura", display: "Ventura County", regions: ["greater los angeles", "central coast", "southern california", "socal"], coord: { lat: 34.37, lng: -119.14 } },
  // Inland Empire
  { name: "riverside", display: "Riverside County", regions: ["inland empire", "southern california", "socal"], coord: { lat: 33.74, lng: -116.0 } },
  { name: "san bernardino", display: "San Bernardino County", regions: ["inland empire", "southern california", "socal"], coord: { lat: 34.84, lng: -116.18 } },
  // San Diego & Imperial
  { name: "san diego", display: "San Diego County", regions: ["san diego", "southern california", "socal"], coord: { lat: 32.72, lng: -117.16 } },
  { name: "imperial", display: "Imperial County", regions: ["southern california", "socal"], coord: { lat: 33.04, lng: -115.36 } },
  // Sacramento Valley
  { name: "sacramento", display: "Sacramento County", regions: ["sacramento", "sacramento valley", "northern california"], coord: { lat: 38.58, lng: -121.49 } },
  { name: "placer", display: "Placer County", regions: ["sacramento", "sacramento valley", "northern california"], coord: { lat: 39.06, lng: -120.72 } },
  { name: "el dorado", display: "El Dorado County", regions: ["sacramento", "sacramento valley", "sierra nevada", "northern california"], coord: { lat: 38.78, lng: -120.52 } },
  { name: "yolo", display: "Yolo County", regions: ["sacramento", "sacramento valley", "northern california"], coord: { lat: 38.68, lng: -121.9 } },
  { name: "sutter", display: "Sutter County", regions: ["sacramento valley", "northern california"], coord: { lat: 39.03, lng: -121.69 } },
  { name: "yuba", display: "Yuba County", regions: ["sacramento valley", "northern california"], coord: { lat: 39.27, lng: -121.35 } },
  { name: "butte", display: "Butte County", regions: ["sacramento valley", "northern california"], coord: { lat: 39.67, lng: -121.6 } },
  { name: "shasta", display: "Shasta County", regions: ["northern california"], coord: { lat: 40.76, lng: -122.04 } },
  // Central Valley
  { name: "san joaquin", display: "San Joaquin County", regions: ["central valley", "northern california"], coord: { lat: 37.93, lng: -121.27 } },
  { name: "stanislaus", display: "Stanislaus County", regions: ["central valley"], coord: { lat: 37.56, lng: -120.99 } },
  { name: "merced", display: "Merced County", regions: ["central valley"], coord: { lat: 37.19, lng: -120.72 } },
  { name: "madera", display: "Madera County", regions: ["central valley"], coord: { lat: 37.21, lng: -119.76 } },
  { name: "fresno", display: "Fresno County", regions: ["central valley"], coord: { lat: 36.74, lng: -119.79 } },
  { name: "kings", display: "Kings County", regions: ["central valley"], coord: { lat: 36.07, lng: -119.81 } },
  { name: "tulare", display: "Tulare County", regions: ["central valley"], coord: { lat: 36.22, lng: -118.8 } },
  { name: "kern", display: "Kern County", regions: ["central valley", "southern california"], coord: { lat: 35.34, lng: -118.73 } },
  // Central Coast
  { name: "santa cruz", display: "Santa Cruz County", regions: ["central coast", "bay area", "northern california"], coord: { lat: 37.05, lng: -122.01 } },
  { name: "monterey", display: "Monterey County", regions: ["central coast"], coord: { lat: 36.24, lng: -121.31 } },
  { name: "san benito", display: "San Benito County", regions: ["central coast"], coord: { lat: 36.61, lng: -121.08 } },
  { name: "san luis obispo", display: "San Luis Obispo County", regions: ["central coast"], coord: { lat: 35.39, lng: -120.45 } },
  { name: "santa barbara", display: "Santa Barbara County", regions: ["central coast", "southern california"], coord: { lat: 34.67, lng: -120.04 } },
  // North Coast & Far North
  { name: "humboldt", display: "Humboldt County", regions: ["north coast", "northern california"], coord: { lat: 40.7, lng: -123.92 } },
  { name: "mendocino", display: "Mendocino County", regions: ["north coast", "northern california"], coord: { lat: 39.43, lng: -123.43 } },
  { name: "del norte", display: "Del Norte County", regions: ["north coast", "northern california"], coord: { lat: 41.74, lng: -123.9 } },
  { name: "lake", display: "Lake County", regions: ["north coast", "northern california"], coord: { lat: 39.1, lng: -122.75 } },
  { name: "siskiyou", display: "Siskiyou County", regions: ["northern california"], coord: { lat: 41.59, lng: -122.54 } },
  { name: "tehama", display: "Tehama County", regions: ["northern california"], coord: { lat: 40.13, lng: -122.23 } },
  { name: "nevada", display: "Nevada County", regions: ["sierra nevada", "northern california"], coord: { lat: 39.3, lng: -120.77 } },
];

const COUNTY_BY_NAME = new Map<string, CountyInfo>(
  COUNTIES.map((c) => [c.name, c]),
);

interface CityInfo {
  county: string;
  coord: Coord;
}

// Major California cities & procurement hubs mapped to county + coordinates.
const CITIES: Record<string, CityInfo> = {
  // Bay Area
  "san francisco": { county: "san francisco", coord: { lat: 37.7749, lng: -122.4194 } },
  "san jose": { county: "santa clara", coord: { lat: 37.3382, lng: -121.8863 } },
  "oakland": { county: "alameda", coord: { lat: 37.8044, lng: -122.2712 } },
  "fremont": { county: "alameda", coord: { lat: 37.5485, lng: -121.9886 } },
  "berkeley": { county: "alameda", coord: { lat: 37.8715, lng: -122.273 } },
  "hayward": { county: "alameda", coord: { lat: 37.6688, lng: -122.0808 } },
  "livermore": { county: "alameda", coord: { lat: 37.6819, lng: -121.768 } },
  "pleasanton": { county: "alameda", coord: { lat: 37.6624, lng: -121.8747 } },
  "alameda": { county: "alameda", coord: { lat: 37.7652, lng: -122.2416 } },
  "san leandro": { county: "alameda", coord: { lat: 37.7249, lng: -122.1561 } },
  "union city": { county: "alameda", coord: { lat: 37.5934, lng: -122.0439 } },
  "dublin": { county: "alameda", coord: { lat: 37.7022, lng: -121.9358 } },
  "newark": { county: "alameda", coord: { lat: 37.5297, lng: -122.0402 } },
  "sunnyvale": { county: "santa clara", coord: { lat: 37.3688, lng: -122.0363 } },
  "santa clara": { county: "santa clara", coord: { lat: 37.3541, lng: -121.9552 } },
  "mountain view": { county: "santa clara", coord: { lat: 37.3861, lng: -122.0839 } },
  "palo alto": { county: "santa clara", coord: { lat: 37.4419, lng: -122.143 } },
  "milpitas": { county: "santa clara", coord: { lat: 37.4323, lng: -121.8996 } },
  "cupertino": { county: "santa clara", coord: { lat: 37.323, lng: -122.0322 } },
  "campbell": { county: "santa clara", coord: { lat: 37.2872, lng: -121.95 } },
  "los gatos": { county: "santa clara", coord: { lat: 37.2358, lng: -121.9624 } },
  "morgan hill": { county: "santa clara", coord: { lat: 37.1305, lng: -121.6544 } },
  "gilroy": { county: "santa clara", coord: { lat: 37.0058, lng: -121.5683 } },
  "san mateo": { county: "san mateo", coord: { lat: 37.563, lng: -122.3255 } },
  "redwood city": { county: "san mateo", coord: { lat: 37.4852, lng: -122.2364 } },
  "daly city": { county: "san mateo", coord: { lat: 37.6879, lng: -122.4702 } },
  "south san francisco": { county: "san mateo", coord: { lat: 37.6547, lng: -122.4077 } },
  "menlo park": { county: "san mateo", coord: { lat: 37.453, lng: -122.1817 } },
  "burlingame": { county: "san mateo", coord: { lat: 37.5841, lng: -122.3661 } },
  "san bruno": { county: "san mateo", coord: { lat: 37.6305, lng: -122.4111 } },
  "concord": { county: "contra costa", coord: { lat: 37.978, lng: -122.0311 } },
  "richmond": { county: "contra costa", coord: { lat: 37.9358, lng: -122.3477 } },
  "antioch": { county: "contra costa", coord: { lat: 38.0049, lng: -121.8058 } },
  "walnut creek": { county: "contra costa", coord: { lat: 37.9101, lng: -122.0652 } },
  "san ramon": { county: "contra costa", coord: { lat: 37.7799, lng: -121.978 } },
  "pittsburg": { county: "contra costa", coord: { lat: 38.028, lng: -121.8847 } },
  "brentwood": { county: "contra costa", coord: { lat: 37.9319, lng: -121.6958 } },
  "martinez": { county: "contra costa", coord: { lat: 38.0194, lng: -122.1341 } },
  "santa rosa": { county: "sonoma", coord: { lat: 38.4404, lng: -122.7141 } },
  "petaluma": { county: "sonoma", coord: { lat: 38.2324, lng: -122.6367 } },
  "vallejo": { county: "solano", coord: { lat: 38.1041, lng: -122.2566 } },
  "fairfield": { county: "solano", coord: { lat: 38.2494, lng: -122.04 } },
  "vacaville": { county: "solano", coord: { lat: 38.3566, lng: -121.9877 } },
  "napa": { county: "napa", coord: { lat: 38.2975, lng: -122.2869 } },
  "san rafael": { county: "marin", coord: { lat: 37.9735, lng: -122.5311 } },
  "novato": { county: "marin", coord: { lat: 38.1074, lng: -122.5697 } },
  // Greater LA & Orange County
  "los angeles": { county: "los angeles", coord: { lat: 34.0522, lng: -118.2437 } },
  "long beach": { county: "los angeles", coord: { lat: 33.7701, lng: -118.1937 } },
  "glendale": { county: "los angeles", coord: { lat: 34.1425, lng: -118.2551 } },
  "pasadena": { county: "los angeles", coord: { lat: 34.1478, lng: -118.1445 } },
  "burbank": { county: "los angeles", coord: { lat: 34.1808, lng: -118.309 } },
  "santa monica": { county: "los angeles", coord: { lat: 34.0195, lng: -118.4912 } },
  "torrance": { county: "los angeles", coord: { lat: 33.8358, lng: -118.3406 } },
  "inglewood": { county: "los angeles", coord: { lat: 33.9617, lng: -118.3531 } },
  "santa clarita": { county: "los angeles", coord: { lat: 34.3917, lng: -118.5426 } },
  "pomona": { county: "los angeles", coord: { lat: 34.0551, lng: -117.75 } },
  "palmdale": { county: "los angeles", coord: { lat: 34.5794, lng: -118.1165 } },
  "lancaster": { county: "los angeles", coord: { lat: 34.6868, lng: -118.1542 } },
  "el monte": { county: "los angeles", coord: { lat: 34.0686, lng: -118.0276 } },
  "downey": { county: "los angeles", coord: { lat: 33.9401, lng: -118.1332 } },
  "west covina": { county: "los angeles", coord: { lat: 34.0686, lng: -117.939 } },
  "norwalk": { county: "los angeles", coord: { lat: 33.9022, lng: -118.0817 } },
  "compton": { county: "los angeles", coord: { lat: 33.8958, lng: -118.2201 } },
  "carson": { county: "los angeles", coord: { lat: 33.8317, lng: -118.2817 } },
  "culver city": { county: "los angeles", coord: { lat: 34.0211, lng: -118.3965 } },
  "beverly hills": { county: "los angeles", coord: { lat: 34.0736, lng: -118.4004 } },
  "whittier": { county: "los angeles", coord: { lat: 33.9792, lng: -118.0328 } },
  "alhambra": { county: "los angeles", coord: { lat: 34.0953, lng: -118.127 } },
  "anaheim": { county: "orange", coord: { lat: 33.8366, lng: -117.9143 } },
  "santa ana": { county: "orange", coord: { lat: 33.7455, lng: -117.8677 } },
  "irvine": { county: "orange", coord: { lat: 33.6846, lng: -117.8265 } },
  "huntington beach": { county: "orange", coord: { lat: 33.6595, lng: -117.9988 } },
  "garden grove": { county: "orange", coord: { lat: 33.7739, lng: -117.9414 } },
  "orange": { county: "orange", coord: { lat: 33.7879, lng: -117.8531 } },
  "fullerton": { county: "orange", coord: { lat: 33.8704, lng: -117.9242 } },
  "costa mesa": { county: "orange", coord: { lat: 33.6412, lng: -117.9187 } },
  "mission viejo": { county: "orange", coord: { lat: 33.6, lng: -117.672 } },
  "newport beach": { county: "orange", coord: { lat: 33.6189, lng: -117.9298 } },
  "tustin": { county: "orange", coord: { lat: 33.7458, lng: -117.8262 } },
  "oxnard": { county: "ventura", coord: { lat: 34.1975, lng: -119.1771 } },
  "thousand oaks": { county: "ventura", coord: { lat: 34.1706, lng: -118.8376 } },
  "simi valley": { county: "ventura", coord: { lat: 34.2694, lng: -118.7815 } },
  "ventura": { county: "ventura", coord: { lat: 34.2805, lng: -119.2945 } },
  "camarillo": { county: "ventura", coord: { lat: 34.2164, lng: -119.0376 } },
  // Inland Empire
  "riverside": { county: "riverside", coord: { lat: 33.9806, lng: -117.3755 } },
  "corona": { county: "riverside", coord: { lat: 33.8753, lng: -117.5664 } },
  "moreno valley": { county: "riverside", coord: { lat: 33.9425, lng: -117.2297 } },
  "murrieta": { county: "riverside", coord: { lat: 33.5539, lng: -117.2139 } },
  "temecula": { county: "riverside", coord: { lat: 33.4936, lng: -117.1484 } },
  "palm springs": { county: "riverside", coord: { lat: 33.8303, lng: -116.5453 } },
  "indio": { county: "riverside", coord: { lat: 33.7206, lng: -116.2156 } },
  "san bernardino": { county: "san bernardino", coord: { lat: 34.1083, lng: -117.2898 } },
  "fontana": { county: "san bernardino", coord: { lat: 34.0922, lng: -117.435 } },
  "ontario": { county: "san bernardino", coord: { lat: 34.0633, lng: -117.6509 } },
  "rancho cucamonga": { county: "san bernardino", coord: { lat: 34.1064, lng: -117.5931 } },
  "victorville": { county: "san bernardino", coord: { lat: 34.5362, lng: -117.2928 } },
  "redlands": { county: "san bernardino", coord: { lat: 34.0556, lng: -117.1825 } },
  "rialto": { county: "san bernardino", coord: { lat: 34.1064, lng: -117.3703 } },
  "upland": { county: "san bernardino", coord: { lat: 34.0975, lng: -117.6484 } },
  // San Diego
  "san diego": { county: "san diego", coord: { lat: 32.7157, lng: -117.1611 } },
  "chula vista": { county: "san diego", coord: { lat: 32.6401, lng: -117.0842 } },
  "oceanside": { county: "san diego", coord: { lat: 33.1959, lng: -117.3795 } },
  "escondido": { county: "san diego", coord: { lat: 33.1192, lng: -117.0864 } },
  "carlsbad": { county: "san diego", coord: { lat: 33.1581, lng: -117.3506 } },
  "el cajon": { county: "san diego", coord: { lat: 32.7948, lng: -116.9625 } },
  "vista": { county: "san diego", coord: { lat: 33.2, lng: -117.2425 } },
  "san marcos": { county: "san diego", coord: { lat: 33.1434, lng: -117.1661 } },
  "encinitas": { county: "san diego", coord: { lat: 33.037, lng: -117.292 } },
  "national city": { county: "san diego", coord: { lat: 32.6781, lng: -117.0992 } },
  "la mesa": { county: "san diego", coord: { lat: 32.7678, lng: -117.0231 } },
  "poway": { county: "san diego", coord: { lat: 32.9628, lng: -117.0359 } },
  // Sacramento Valley
  "sacramento": { county: "sacramento", coord: { lat: 38.5816, lng: -121.4944 } },
  "elk grove": { county: "sacramento", coord: { lat: 38.4088, lng: -121.3716 } },
  "folsom": { county: "sacramento", coord: { lat: 38.678, lng: -121.1761 } },
  "rancho cordova": { county: "sacramento", coord: { lat: 38.5891, lng: -121.3027 } },
  "citrus heights": { county: "sacramento", coord: { lat: 38.7071, lng: -121.2811 } },
  "roseville": { county: "placer", coord: { lat: 38.7521, lng: -121.288 } },
  "rocklin": { county: "placer", coord: { lat: 38.7907, lng: -121.2358 } },
  "davis": { county: "yolo", coord: { lat: 38.5449, lng: -121.7405 } },
  "woodland": { county: "yolo", coord: { lat: 38.6785, lng: -121.7733 } },
  "west sacramento": { county: "yolo", coord: { lat: 38.5805, lng: -121.5302 } },
  "chico": { county: "butte", coord: { lat: 39.7285, lng: -121.8375 } },
  "redding": { county: "shasta", coord: { lat: 40.5865, lng: -122.3917 } },
  "yuba city": { county: "sutter", coord: { lat: 39.1404, lng: -121.6169 } },
  // Central Valley
  "fresno": { county: "fresno", coord: { lat: 36.7378, lng: -119.7871 } },
  "clovis": { county: "fresno", coord: { lat: 36.8252, lng: -119.7029 } },
  "bakersfield": { county: "kern", coord: { lat: 35.3733, lng: -119.0187 } },
  "stockton": { county: "san joaquin", coord: { lat: 37.9577, lng: -121.2908 } },
  "tracy": { county: "san joaquin", coord: { lat: 37.7397, lng: -121.4252 } },
  "manteca": { county: "san joaquin", coord: { lat: 37.7974, lng: -121.2161 } },
  "lodi": { county: "san joaquin", coord: { lat: 38.1341, lng: -121.2722 } },
  "modesto": { county: "stanislaus", coord: { lat: 37.6391, lng: -120.9969 } },
  "turlock": { county: "stanislaus", coord: { lat: 37.4947, lng: -120.8466 } },
  "merced": { county: "merced", coord: { lat: 37.3022, lng: -120.483 } },
  "visalia": { county: "tulare", coord: { lat: 36.3302, lng: -119.2921 } },
  "tulare": { county: "tulare", coord: { lat: 36.2077, lng: -119.3473 } },
  "hanford": { county: "kings", coord: { lat: 36.3275, lng: -119.6457 } },
  "madera": { county: "madera", coord: { lat: 36.9613, lng: -120.0607 } },
  // Central Coast & North Coast
  "santa barbara": { county: "santa barbara", coord: { lat: 34.4208, lng: -119.6982 } },
  "santa maria": { county: "santa barbara", coord: { lat: 34.953, lng: -120.4357 } },
  "san luis obispo": { county: "san luis obispo", coord: { lat: 35.2828, lng: -120.6596 } },
  "salinas": { county: "monterey", coord: { lat: 36.6777, lng: -121.6555 } },
  "monterey": { county: "monterey", coord: { lat: 36.6002, lng: -121.8947 } },
  "santa cruz": { county: "santa cruz", coord: { lat: 36.9741, lng: -122.0308 } },
  "watsonville": { county: "santa cruz", coord: { lat: 36.9102, lng: -121.7569 } },
  "hollister": { county: "san benito", coord: { lat: 36.8525, lng: -121.4016 } },
  "paso robles": { county: "san luis obispo", coord: { lat: 35.6266, lng: -120.691 } },
  "lompoc": { county: "santa barbara", coord: { lat: 34.6391, lng: -120.4579 } },
  "eureka": { county: "humboldt", coord: { lat: 40.8021, lng: -124.1637 } },
};

const REGION_ALIASES: Record<string, string> = {
  "sf bay area": "bay area",
  "san francisco bay area": "bay area",
  "bay area": "bay area",
  "silicon valley": "silicon valley",
  "south bay": "south bay",
  "north bay": "north bay",
  "peninsula": "peninsula",
  "greater la": "greater los angeles",
  "greater los angeles": "greater los angeles",
  "los angeles metro": "los angeles metro",
  "la metro": "los angeles metro",
  "socal": "socal",
  "southern california": "southern california",
  "norcal": "northern california",
  "northern california": "northern california",
  "inland empire": "inland empire",
  "central valley": "central valley",
  "central coast": "central coast",
  "north coast": "north coast",
  "sacramento valley": "sacramento valley",
  "sierra nevada": "sierra nevada",
};

interface ResolvedPlace {
  city?: string;
  county?: CountyInfo;
  region?: string;
  isCalifornia: boolean;
  coord?: Coord;
}

// Region names with a city's name inside them, so "San Francisco Bay Area"
// isn't read as the city of San Francisco.
const REGIONS_NAMING_A_CITY = /\b(?:san francisco bay area|greater los angeles|los angeles metro|sacramento valley)\b/g;

function normalizeText(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\bcounty of\s+/g, "")
    .replace(/\bcity of\s+/g, "")
    .replace(/\bcounty\b/g, "")
    .replace(/,\s*ca\b/g, "")
    .replace(/\bcalifornia\b/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// "Orange Avenue" is not Orange County, so street names are dropped before
// looking for places. "St. Helena" is the one listed city that looks like one.
function withoutStreets(raw: string): string {
  return raw.replace(
    /\b(?:[A-Z0-9][\w'.]*\s+){1,3}(?:Street|St|Avenue|Ave|Boulevard|Blvd|Road|Rd|Drive|Dr|Lane|Ln|Way|Highway|Hwy|Parkway|Pkwy)\b(?!\.?\s+Helena)\.?/gi,
    " ",
  );
}

function hasWord(text: string, word: string): boolean {
  return new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(text);
}

export function haversineMiles(a: Coord, b: Coord): number {
  const R = 3958.8; // Earth radius in statute miles
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h =
    sinLat * sinLat +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * sinLng * sinLng;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function resolveCaliforniaPlace(raw: string): ResolvedPlace {
  const text = withoutStreets(raw);
  const full = text.toLowerCase().replace(/\s+/g, " ").trim();
  const lower = full.replace(REGIONS_NAMING_A_CITY, " ");
  const norm = normalizeText(lower);

  // Strip explicit "<name> county" / "county of <name>" segments before scanning
  // city names so "Palo Alto, Santa Clara County, CA" resolves to Palo Alto
  // rather than Santa Clara.
  const withoutCountyPhrases = lower
    .replace(/\bcounty\s+of\s+[a-z\s]+?(?=,|$)/g, " ")
    .replace(/\b[a-z][a-z\s]*?\s+county\b/g, " ");
  const cityNorm = normalizeText(withoutCountyPhrases);

  // 1. Check city match (longest key first so "south san francisco" beats "san francisco")
  const cityKeys = Object.keys(CITIES).sort((a, b) => b.length - a.length);
  for (const city of cityKeys) {
    if (cityNorm === city || hasWord(withoutCountyPhrases, city)) {
      const info = CITIES[city];
      return {
        city,
        county: COUNTY_BY_NAME.get(info.county),
        isCalifornia: true,
        coord: info.coord,
      };
    }
  }

  // 2. Check county match
  for (const county of COUNTIES) {
    if (norm === county.name || hasWord(lower, county.name)) {
      return {
        county,
        isCalifornia: true,
        coord: county.coord,
      };
    }
  }

  // 3. Check metro/region alias
  for (const [alias, canonical] of Object.entries(REGION_ALIASES)) {
    if (normalizeText(full) === alias || hasWord(full, alias)) {
      return {
        region: canonical,
        isCalifornia: true,
      };
    }
  }

  // 4. Statewide California indicator
  const isCa =
    full.includes("california") ||
    full === "ca" ||
    /,\s*ca\b/.test(full) ||
    /\bstatewide\b/.test(full);

  return { isCalifornia: isCa };
}

function isStatewideCalifornia(area: GeoWorkArea): boolean {
  const n = area.name.trim().toLowerCase();
  return (
    area.kind === "state" &&
    (n === "ca" || n === "california" || n === "statewide")
  ) || n === "california" || n === "ca" || n === "statewide";
}

export function matchWorkAreas(
  rfpLocation: string,
  workAreas: GeoWorkArea[],
): GeoMatchResult {
  if (!rfpLocation || workAreas.length === 0) {
    return {
      matched: false,
      strength: "none",
      score: 0,
      detail: `${rfpLocation || "Unknown location"} not in any of your work areas.`,
    };
  }

  const rfpLower = withoutStreets(rfpLocation).toLowerCase();
  const rfpPlace = resolveCaliforniaPlace(rfpLocation);

  let best: GeoMatchResult | null = null;
  const consider = (candidate: GeoMatchResult) => {
    if (!best || candidate.score > best.score) best = candidate;
  };

  for (const area of workAreas) {
    const areaLower = area.name.trim().toLowerCase();
    if (!areaLower) continue;

    // 1. Direct string containment
    if (rfpLower.includes(areaLower)) {
      consider({
        matched: true,
        strength: "exact",
        score: 1.0,
        matchedArea: area,
        detail: `${rfpLocation} is directly in your work area (${area.name}).`,
      });
      continue;
    }

    // 2. Statewide California work area
    if (isStatewideCalifornia(area) && rfpPlace.isCalifornia) {
      consider({
        matched: true,
        strength: "state",
        score: 0.9,
        matchedArea: area,
        detail: `${rfpLocation} is within your statewide California service area.`,
      });
      continue;
    }

    const areaPlace = resolveCaliforniaPlace(area.name);

    // The same region, whatever each side calls it ("Greater LA").
    if (areaPlace.region && areaPlace.region === rfpPlace.region) {
      consider({
        matched: true,
        strength: "region",
        score: 0.9,
        matchedArea: area,
        detail: `${rfpLocation} is your ${area.name} region.`,
      });
      continue;
    }

    // 3. Explicit radiusMiles takes strict precedence over county/region
    // fallback when both coordinates resolve to known cities. When the RFP
    // only resolved to a county centroid (unknown city) in the same county as
    // the work area, avoid falsely rejecting a nearby city on centroid error.
    if (area.radiusMiles && area.radiusMiles > 0) {
      if (areaPlace.coord && rfpPlace.coord) {
        const miles = Math.round(haversineMiles(areaPlace.coord, rfpPlace.coord));
        if (miles <= area.radiusMiles) {
          consider({
            matched: true,
            strength: "radius",
            score: miles <= area.radiusMiles * 0.5 ? 0.95 : 0.85,
            matchedArea: area,
            distanceMiles: miles,
            detail: `${rfpLocation} is ~${miles} mi from ${area.name} (within your ${area.radiusMiles} mi radius).`,
          });
        } else if (
          !rfpPlace.city &&
          areaPlace.county &&
          rfpPlace.county &&
          areaPlace.county.name === rfpPlace.county.name
        ) {
          consider({
            matched: true,
            strength: "nearby",
            score: 0.8,
            matchedArea: area,
            detail: `${rfpLocation} is in ${rfpPlace.county.display} (same county as ${area.name}; exact city coordinates unavailable for strict ${area.radiusMiles} mi radius).`,
          });
        }
      }
      continue;
    }

    // 4. County contains RFP city/county
    if (
      areaPlace.county &&
      rfpPlace.county &&
      areaPlace.county.name === rfpPlace.county.name
    ) {
      const isAreaCounty = area.kind === "county" || !areaPlace.city;
      consider({
        matched: true,
        strength: isAreaCounty ? "county" : "nearby",
        score: isAreaCounty ? 0.95 : 0.85,
        matchedArea: area,
        detail: isAreaCounty
          ? `${rfpLocation} is in ${areaPlace.county.display} (your work area).`
          : `${rfpLocation} is in the same county (${areaPlace.county.display}) as ${area.name}.`,
      });
      continue;
    }

    // 5. Metro / Region contains RFP county
    if (
      areaPlace.region &&
      rfpPlace.county &&
      rfpPlace.county.regions.includes(areaPlace.region)
    ) {
      consider({
        matched: true,
        strength: "region",
        score: 0.9,
        matchedArea: area,
        detail: `${rfpLocation} (${rfpPlace.county.display}) is in your ${area.name} region.`,
      });
      continue;
    }

    // The other way round: the RFP names only a region, and this area is in it.
    if (rfpPlace.region && !rfpPlace.county && areaPlace.county?.regions.includes(rfpPlace.region)) {
      consider({
        matched: true,
        strength: "nearby",
        score: 0.65,
        matchedArea: area,
        detail: `${area.name} is part of ${rfpLocation}, but the RFP doesn't say where in it the work is.`,
      });
      continue;
    }

    // 6. Default nearby Haversine check (35mi for city work areas without radiusMiles)
    if (areaPlace.coord && rfpPlace.coord) {
      const miles = Math.round(haversineMiles(areaPlace.coord, rfpPlace.coord));
      if (miles <= 35) {
        consider({
          matched: true,
          strength: "nearby",
          score: 0.75,
          matchedArea: area,
          distanceMiles: miles,
          detail: `${rfpLocation} is ~${miles} mi from ${area.name}.`,
        });
        continue;
      }
    }

    // 6. Same broad metro region fallback (soft partial)
    if (areaPlace.county && rfpPlace.county) {
      const sharedRegion = areaPlace.county.regions.find(
        (r) =>
          r !== "northern california" &&
          r !== "southern california" &&
          r !== "socal" &&
          rfpPlace.county!.regions.includes(r),
      );
      if (sharedRegion) {
        consider({
          matched: true,
          strength: "nearby",
          score: 0.65,
          matchedArea: area,
          detail: `${rfpLocation} is in the same metro region (${sharedRegion}) as ${area.name}.`,
        });
      }
    }
  }

  if (best) return best;

  return {
    matched: false,
    strength: "none",
    score: 0,
    detail: `${rfpLocation} is outside your listed work areas.`,
  };
}

// Postal codes and names of the other states. Nevada is left out of the names
// because it's also a California county; "NV" still counts.
const OTHER_STATE =
  /,\s*(?!CA\b)(?:A[KLRZ]|C[OT]|D[CE]|FL|GA|HI|I[ADLN]|K[SY]|LA|M[ADEINOST]|N[CDEHJMVY]|O[HKR]|PA|RI|S[CD]|T[NX]|UT|V[AT]|W[AIVY])\b|\b(?:Arizona|Oregon|Washington|Texas|Ohio|Hawaii|Utah|Idaho|Colorado|Florida|New York|Virginia)\b/;

/**
 * Whether the text says where the work is, precisely enough to call it outside
 * someone's work areas. "California", "City Hall" and street names don't.
 */
export function isPlaceable(location: string): boolean {
  const place = resolveCaliforniaPlace(location);
  return Boolean(place.city || place.county || place.region) || OTHER_STATE.test(location);
}

/**
 * The location to match on. When the RFP's own location can't be placed, a city
 * or county agency tells us where it is. Null when nothing does.
 */
export function matchableLocation(
  location: string | null | undefined,
  agency: string | null | undefined,
): string | null {
  if (location && isPlaceable(location)) return location;
  if (agency && /\b(?:city|town|county) of\b|\bcounty\b/i.test(agency) && isPlaceable(agency)) {
    return agency;
  }
  return null;
}

/**
 * The vendor's travel limit: "I won't go more than X miles outside the places
 * I listed." It covers the whole list. Rows store it as isHard + radiusMiles,
 * and older profiles set those city by city, so any limited row turns it on
 * for all of them, with the widest radius. Null when there is no limit.
 */
export function travelLimit(
  areas: Pick<GeoWorkArea, "isHard" | "radiusMiles">[],
): { radiusMiles: number } | null {
  const limited = areas.filter((a) => a.isHard);
  if (limited.length === 0) return null;
  return { radiusMiles: Math.max(...limited.map((a) => a.radiusMiles ?? 0)) };
}

/**
 * Whether an RFP is in one of the vendor's places or within `radiusMiles` of
 * one. Nearby matches are fine for scoring but not here: a limit of Oakland,
 * 0 miles, must not let Fremont through. An RFP that names only the county or
 * region a listed place is in gets through, since the work could be there.
 */
export function isWithinTravelLimit(rfpLocation: string, areas: GeoWorkArea[], radiusMiles: number): boolean {
  const rfp = resolveCaliforniaPlace(rfpLocation);
  return areas.some((area) => {
    const inside = matchWorkAreas(rfpLocation, [{ ...area, radiusMiles: null }]);
    if (inside.matched && inside.strength !== "nearby") return true;
    const county = resolveCaliforniaPlace(area.name).county;
    if (county && !rfp.city) {
      if (rfp.county ? rfp.county.name === county.name : rfp.region && county.regions.includes(rfp.region)) return true;
    }
    return radiusMiles > 0 && matchWorkAreas(rfpLocation, [{ ...area, radiusMiles }]).matched;
  });
}
