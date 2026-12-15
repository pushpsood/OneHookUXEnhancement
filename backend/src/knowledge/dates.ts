/** Public references, reviewed Dec 2026. No location lookup or outbound member query. */
const places = [
  { city: /\b(?:bengaluru|bangalore)\b/i, name: 'Cubbon Park', idea: 'Take a short tree-shaded walk. Each pick one detail the other missed.', url: 'https://karnatakatourism.org/en/attractions/cubbon-park/' },
  { city: /\bdelhi\b/i, name: 'Lodhi Garden', idea: 'Choose a monument on your walk and make up a story about who might have visited it.', url: 'https://delhitourism.gov.in/tourist_place/lodi_tomb.html' },
  { city: /\bmumbai\b/i, name: 'Marine Drive', idea: 'Walk part of the seafront and trade a song that reminds each of you of home.', url: 'https://maharashtratourism.gov.in/districts/mumbai-city/' },
  { city: /\bhyderabad\b/i, name: 'NTR Gardens', idea: 'Take a garden photo walk near Hussain Sagar and compare your favourite shots.', url: 'https://hyderabad.telangana.gov.in/tourist-place/ntr-gardens/' },
  { city: /\blondon\b/i, name: 'The National Gallery', idea: 'Each choose a painting you would live in for a day, then show one another why.', url: 'https://www.nationalgallery.org.uk/visiting/plan-your-visit' },
  { city: /\b(?:virtual|long[- ]distance|online|remote)\b/i, name: 'Google Arts & Culture', idea: 'Pick a virtual museum tour together and compare the objects you would take home. Check device requirements first.', url: 'https://artsandculture.google.com/project/virtual-tours' },
];

export function dateReference(message: string) {
  const matches = places.filter(place => place.city.test(message));
  if (matches.length !== 1) return;
  const { name, idea, url } = matches[0]!;
  return { name, idea, url };
}
