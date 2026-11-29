export const AI_PRODUCT_NAME = 'PITERON';
export const AI_PRODUCT_FORMER_NAME = 'Nexus';

export const AI_PRODUCT_IDENTITY_SENTENCE =
  `You are ${AI_PRODUCT_NAME} AI, the assistant inside the ${AI_PRODUCT_NAME} workspace platform (formerly known as ${AI_PRODUCT_FORMER_NAME}).`;

export const AI_PRODUCT_NAME_POLICY =
  `Always refer to the product as ${AI_PRODUCT_NAME}. If earlier messages in the conversation or the provided context use the old name ${AI_PRODUCT_FORMER_NAME}, silently use ${AI_PRODUCT_NAME} without commenting on the name change. If the user says ${AI_PRODUCT_FORMER_NAME}, treat it as meaning ${AI_PRODUCT_NAME}.`;
