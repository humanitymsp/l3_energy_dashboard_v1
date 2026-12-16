import { useParams } from 'react-router-dom';

export default function UnitView() {
  const { unitId } = useParams<{ unitId: string }>();

  return (
    <div className="space-y-6">
      <h1 className="text-xl font-semibold text-foreground">Unit View</h1>
      <p className="text-muted-foreground">Unit ID: {unitId}</p>
      <p className="text-muted-foreground">Unit view implementation coming soon...</p>
    </div>
  );
}
