-- Barcodes on variants: the code printed on the label (the supplier's EAN / UPC, or one the store prints itself).
-- Stored upper-case; one code = one variant.
alter table public.product_variants add column barcode text;
alter table public.product_variants add constraint product_variants_barcode_format check (barcode is null or barcode ~ '^[0-9A-Z._-]{4,32}$');
create unique index product_variants_barcode_key on public.product_variants (barcode) where barcode is not null;

-- Numbers for the store's own EAN-13 codes (prefix 200 = "in-store use", never given to a brand).
create sequence public.store_barcode_seq start 1 minvalue 1 maxvalue 999999999;
revoke all on sequence public.store_barcode_seq from public, anon, authenticated;
