import Layout from "@/components/user/Layout/Layout";
import PrizeCardList from "@/components/user/cards/PrizeCardList/PrizeCardList";
import { usePublicSession } from "@/features/user/public-session";

export function PrizesPage() {
  const {
    state: { prizes, appState },
  } = usePublicSession();

  return (
    <Layout appState={appState}>
      <PrizeCardList prizes={prizes} />
    </Layout>
  );
}
