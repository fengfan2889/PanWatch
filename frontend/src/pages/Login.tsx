import { useState, useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import { authApi } from '@panwatch/api'
import { Input } from '@panwatch/base-ui/components/ui/input'
import { Label } from '@panwatch/base-ui/components/ui/label'
import { useToast } from '@panwatch/base-ui/components/ui/toast'
import { useTranslation } from 'react-i18next'
import { changeLocale, normalizeLocale } from '@/i18n'

export default function LoginPage() {
  const navigate = useNavigate()
  const { toast } = useToast()
  const { t, i18n: i18nInstance } = useTranslation(['auth', 'common', 'settings'])
  const currentLocale = normalizeLocale(i18nInstance.resolvedLanguage || i18nInstance.language)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const [isSetup, setIsSetup] = useState(false)
  const [checking, setChecking] = useState(true)

  useEffect(() => {
    // 检查认证状态
    authApi.status()
      .then(data => {
        setIsSetup(!data.initialized)
        setChecking(false)
      })
      .catch(() => setChecking(false))
  }, [])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!username || !password) return

    if (isSetup) {
      if (password !== confirmPassword) {
        toast(t('auth:messages.passwordMismatch'), 'error')
        return
      }
      if (password.length < 6) {
        toast(t('auth:messages.passwordTooShort'), 'error')
        return
      }
    }

    setLoading(true)
    try {
      const data = isSetup
        ? await authApi.setup({ username, password })
        : await authApi.login({ username, password })

      // 保存 token
      localStorage.setItem('token', data.token)
      localStorage.setItem('token_expires', data.expires_at)

      toast(isSetup ? t('auth:messages.setupSuccess') : t('auth:messages.loginSuccess'), 'success')
      navigate('/')
    } catch (e) {
      toast(e instanceof Error ? e.message : t('auth:messages.operationFailed'), 'error')
    } finally {
      setLoading(false)
    }
  }

  if (checking) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-background">
        <span className="h-5 w-5 animate-spin rounded-full border-2 border-foreground/15 border-t-foreground/70" />
      </div>
    )
  }

  return (
    <div className="flex min-h-dvh items-center justify-center bg-background px-5 py-12">
      <button
        type="button"
        className="fixed right-4 top-4 text-[11px] tracking-wide text-muted-foreground/70 transition-colors hover:text-foreground"
        aria-label={t('settings:language.switchAria')}
        onClick={() => void changeLocale(currentLocale === 'zh-CN' ? 'en-US' : 'zh-CN')}
      >
        {t('settings:language.quickSwitch')}
      </button>

      <div className="w-full max-w-[340px]">
        <div className="mb-9 border-t border-foreground/15 pt-7">
          <h1 className="text-[15px] font-medium tracking-[0.18em] text-foreground/85">
            {isSetup ? t('auth:title.setup') : t('auth:title.login')}
          </h1>
          {isSetup && (
            <p className="mt-3 text-[12px] leading-relaxed text-muted-foreground">
              {t('auth:setupHint')}
            </p>
          )}
        </div>

        <form onSubmit={handleSubmit} className="space-y-7">
          <div className="space-y-2">
            <Label htmlFor="login-username" className="text-[11px] font-normal uppercase tracking-[0.12em] text-muted-foreground">
              {t('auth:fields.username')}
            </Label>
            <Input
              id="login-username"
              type="text"
              value={username}
              onChange={e => setUsername(e.target.value)}
              placeholder={t('auth:fields.usernamePlaceholder')}
              className="h-11 rounded-none border-0 border-b border-foreground/15 bg-transparent px-0 text-[15px] shadow-none focus-visible:border-foreground/60 focus-visible:ring-0"
              autoFocus
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="login-password" className="text-[11px] font-normal uppercase tracking-[0.12em] text-muted-foreground">
              {isSetup ? t('auth:fields.passwordSetup') : t('auth:fields.password')}
            </Label>
            <div className="relative">
              <Input
                id="login-password"
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={e => setPassword(e.target.value)}
                placeholder={isSetup ? t('auth:fields.passwordSetupPlaceholder') : t('auth:fields.passwordPlaceholder')}
                className="h-11 rounded-none border-0 border-b border-foreground/15 bg-transparent px-0 pr-16 text-[15px] shadow-none focus-visible:border-foreground/60 focus-visible:ring-0"
              />
              <button
                type="button"
                className="absolute right-0 top-1/2 -translate-y-1/2 px-1 py-2 text-[11px] tracking-wide text-muted-foreground/70 transition-colors hover:text-foreground"
                onClick={() => setShowPassword(!showPassword)}
                aria-label={showPassword ? t('auth:actions.hidePassword') : t('auth:actions.showPassword')}
              >
                {showPassword ? t('auth:actions.hidePassword') : t('auth:actions.showPassword')}
              </button>
            </div>
          </div>

          {isSetup && (
            <div className="space-y-2">
              <Label htmlFor="login-confirm-password" className="text-[11px] font-normal uppercase tracking-[0.12em] text-muted-foreground">
                {t('auth:fields.confirmPassword')}
              </Label>
              <Input
                id="login-confirm-password"
                type={showPassword ? 'text' : 'password'}
                value={confirmPassword}
                onChange={e => setConfirmPassword(e.target.value)}
                placeholder={t('auth:fields.confirmPasswordPlaceholder')}
                className="h-11 rounded-none border-0 border-b border-foreground/15 bg-transparent px-0 text-[15px] shadow-none focus-visible:border-foreground/60 focus-visible:ring-0"
              />
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="mt-1 w-full border border-foreground/80 py-3 text-[13px] font-medium tracking-[0.12em] text-foreground transition-colors hover:bg-foreground hover:text-background disabled:cursor-not-allowed disabled:opacity-50"
          >
            {loading ? (
              <span className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-foreground/20 border-t-foreground align-middle" />
            ) : isSetup ? (
              t('auth:actions.setup')
            ) : (
              t('auth:actions.login')
            )}
          </button>
        </form>
      </div>
    </div>
  )
}
