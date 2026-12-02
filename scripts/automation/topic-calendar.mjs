// Reviewed directory facets and calendar prompts, not claims that events occur.
// Every prompt still needs two current records and normal intent admission.
export const DIRECTORY_FACETS = Object.freeze([
  ...['Italian', 'Thai', 'Japanese', 'Korean', 'Indian', 'Greek', 'Mexican', 'French', 'Vietnamese', 'Lebanese', 'Turkish', 'Ethiopian', 'Spanish', 'Portuguese', 'Caribbean', 'Chinese']
    .map((name) => ({ label: `${name} dining`, pattern: new RegExp(`\\b${name}\\b`, 'i') })),
  { label: 'Vegetarian dining', pattern: /\bvegetarian\b/i },
  { label: 'Vegan dining', pattern: /\bvegan\b/i },
  { label: 'Gluten-free dining', pattern: /\bgluten[ -]free\b/i },
  { label: 'Sourdough bakeries', pattern: /\bsourdough\b/i },
  { label: 'Custom cake bakeries', pattern: /\bcustom cakes?\b/i },
  { label: 'Personal training', pattern: /\bpersonal train(?:ing|ers?)\b/i },
  { label: 'Reformer pilates', pattern: /\breformer\b/i },
  { label: 'Sports physiotherapy', pattern: /\bsports\b/i, titlePattern: /\bsports physiotherapy\b/i, category: /physio/i },
  { label: 'Colour services at hair salons', pattern: /\bcolou?r\b/i, category: /salon/i },
  { label: 'Beard services at barbers', pattern: /\bbeard\b/i, category: /barber/i },
]);

export const SEASONAL_PROMPTS = Object.freeze([
  { label: 'Patio dining', pattern: /\bpatios?\b/i, from: '04-01', through: '09-30' },
  { label: 'Holiday catering', pattern: /\bcatering\b/i, from: '11-01', through: '12-31' },
]);

export const directoryFactText = (record) => [record?.description, record?.subcategory, record?.proTip, record?.answerBlock,
  ...(Array.isArray(record?.tags) ? record.tags : [])].filter((value) => typeof value === 'string').join(' ');

export function directoryTopicPremises(title) {
  return [...DIRECTORY_FACETS, ...SEASONAL_PROMPTS].filter((facet) => (facet.titlePattern ?? facet.pattern).test(title));
}
