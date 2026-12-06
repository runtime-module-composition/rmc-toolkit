import { useState } from "@esm.sh/react";
export const Card = () => {
  const [n] = useState(0);
  return <div>{n}</div>;
};
