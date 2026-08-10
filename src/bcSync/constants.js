export const BC_HEADER_TABLE =
  '[dbo].[FCL1$WMSProduction Order Header$23dc970e-11e8-4d9b-8613-b7582aec86ba]';

export const BC_LINE_TABLE =
  '[dbo].[FCL1$WMS Production Journal Line$23dc970e-11e8-4d9b-8613-b7582aec86ba]';

// Items that must always be relayed to BC with a unit of measure of PC (not KG)
export const PC_UOM_ITEMS = new Set(['H221187', 'H221188', 'H221053']);