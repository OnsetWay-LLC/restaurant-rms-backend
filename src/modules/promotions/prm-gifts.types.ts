/* a free gift the engine wants on the order (reason 'free_gift' of its suggested lines) */
export interface GiftWant {
  promotion_id: string;
  promotion_code: string;
  item_id: string;
  quantity: number;
  /* menu base price of one unit: the full value of the gift */
  unit_price: string;
}
