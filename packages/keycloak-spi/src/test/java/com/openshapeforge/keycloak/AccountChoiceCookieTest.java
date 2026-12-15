// SPDX-License-Identifier: BUSL-1.1
package com.openshapeforge.keycloak;

import java.lang.reflect.Proxy;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.Test;
import static org.junit.Assert.*;
import org.keycloak.authentication.AuthenticationFlowContext;
import org.keycloak.cookie.CookieProvider;
import org.keycloak.models.KeycloakSession;
import org.keycloak.sessions.AuthenticationSessionModel;
import org.keycloak.sessions.AuthenticationSessionProvider;
import org.keycloak.sessions.RootAuthenticationSessionModel;

public class AccountChoiceCookieTest {
    @Test public void passiveAndOrdinaryRequestsRetainNativeCookieBehavior() {
        for (String prompt : new String[]{"none select_account", "none", "login", "consent"}) {
            var reads = new AtomicInteger();
            var rootReads = new AtomicInteger();
            var attempts = new AtomicInteger();
            var cookies = (CookieProvider) Proxy.newProxyInstance(getClass().getClassLoader(), new Class[]{CookieProvider.class}, (p,m,a) -> {
                if (m.getName().equals("get")) { reads.incrementAndGet(); return null; }
                throw new AssertionError("A passive or ordinary request must not change SSO cookies");
            });
            // Keycloak 26.8 checks that the current root survived the cookie lookup.
            var root = (RootAuthenticationSessionModel) Proxy.newProxyInstance(getClass().getClassLoader(),
                    new Class[]{RootAuthenticationSessionModel.class}, (p,m,a) -> {
                if (m.getName().equals("getId")) return "current-root";
                throw new AssertionError("Unexpected root access: " + m.getName());
            });
            var roots = (AuthenticationSessionProvider) Proxy.newProxyInstance(getClass().getClassLoader(),
                    new Class[]{AuthenticationSessionProvider.class}, (p,m,a) -> {
                if (m.getName().equals("getRootAuthenticationSession") && "current-root".equals(a[1])) {
                    rootReads.incrementAndGet();
                    return root;
                }
                throw new AssertionError("Unexpected authentication session access: " + m.getName());
            });
            var session = (KeycloakSession) Proxy.newProxyInstance(getClass().getClassLoader(), new Class[]{KeycloakSession.class}, (p,m,a) -> {
                if (m.getName().equals("getProvider") && a[0] == CookieProvider.class) return cookies;
                if (m.getName().equals("authenticationSessions")) return roots;
                throw new AssertionError("Must not recreate or remove sessions on a passive or ordinary request");
            });
            var auth = (AuthenticationSessionModel) Proxy.newProxyInstance(getClass().getClassLoader(), new Class[]{AuthenticationSessionModel.class}, (p,m,a) -> switch(m.getName()) {
                case "getParentSession" -> root;
                case "getProtocol" -> "openid-connect";
                case "getClientNote" -> prompt;
                default -> null;
            });
            var context = (AuthenticationFlowContext) Proxy.newProxyInstance(getClass().getClassLoader(), new Class[]{AuthenticationFlowContext.class}, (p,m,a) -> switch(m.getName()) {
                case "getAuthenticationSession" -> auth;
                case "getSession" -> session;
                case "getRealm" -> null;
                case "attempted" -> { attempts.incrementAndGet(); yield null; }
                default -> throw new AssertionError("Must not authenticate or challenge without native checks");
            });
            new AccountChoiceCookie().authenticate(context);
            assertEquals(1, reads.get());
            assertEquals(1, rootReads.get());
            assertEquals(1, attempts.get());
        }
    }
}
