import { useCallback, useLayoutEffect, useRef } from 'react';
import { useAuth } from './AuthContext';
import { getSessionToken, scopeOf, subscribeSession, validPayload } from './session';

// Invalidate outstanding work even if the session switches away and back.
export default function useSessionTask(identity = scopeOf) {
  const { payload } = useAuth();
  const scope = identity(payload);
  const version = useRef(0);
  const bumpVersion = useCallback(() => {
    version.current += 1;
  }, []);
  const matches = useCallback(() => {
    const current = validPayload(getSessionToken());
    return !!current && identity(current) === scope;
  }, [identity, scope]);

  useLayoutEffect(() => {
    const unsubscribe = subscribeSession(() => {
      if (!matches()) bumpVersion();
    });
    return () => {
      bumpVersion();
      unsubscribe();
    };
  }, [matches, bumpVersion]);

  return () => {
    const start = version.current;
    return () => start === version.current && matches();
  };
}
