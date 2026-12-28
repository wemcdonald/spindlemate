import { useState, type FormEvent } from "react";
import { errorMessage } from "../api.ts";
import { login } from "../session.ts";

export function LoginScreen() {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await login(password);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };
  return (
    <div className="login">
      <form className="panel panel-body login-card" onSubmit={(e) => void submit(e)}>
        <h2>Spindlemate</h2>
        <label className="field">
          <span className="dim small">Password</span>
          <input type="password" autoFocus autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        {error && <div className="bad" role="alert">{error}</div>}
        <button className="active" type="submit" disabled={busy || password === ""}>Sign in</button>
      </form>
    </div>
  );
}
